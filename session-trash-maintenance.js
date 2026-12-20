/**
 * Host Trash maintenance and startup recovery methods.
 *
 * This module coordinates bounded retention sweeps and replay of committed
 * Trash/restore transactions. It delegates actual delete/restore work and
 * filesystem safety to the Host service methods and shared filesystem module.
 */
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { assertSafeTrashEntryDirectory } from './session-filesystem.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createTrashMaintenanceMethods({
  STARTUP_RECOVERY_LIMIT,
  SWEEP_INTERVAL_MS,
  SWEEP_PURGE_LIMIT,
  RESTORE_PENDING,
  ARTIFACT_DIR_NAME,
  RESTORING_MARKER_FILE_NAME,
}) {
  return {
  /**
   * Reconcile durable trash transactions once the host has finished starting.
   *
   * A trash artifact with no live source is a committed delete: replay its
   * idempotent workspace/cache cleanup. A restore marker, an accounting-pending
   * manifest, or a live target with no trash artifact is instead a committed
   * restore: resume the restore path so workspace accounting is reattached.
   * Ambiguous pairs are preserved for an explicit recovery rather than guessed.
   *
   * @returns counts of recovered deletes, restores and preserved entries.
   */
  async reconcileStartup() {
    if (this.mode !== 'trash') return { deleted: 0, restored: 0, preserved: 0 }
    const entries = await this.refreshTrash()
    let deleted = 0
    let restored = 0
    let preserved = 0
    let examined = 0

    for (const snapshot of entries) {
      if (examined >= STARTUP_RECOVERY_LIMIT) break
      if (typeof snapshot.sessionId !== 'string' || snapshot.sessionId.length === 0) continue
      examined += 1
      try {
        const outcome = await this.runTrashOperation('startup-recovery', snapshot.sessionId, async () => {
          // Re-read under the same per-session lock as delete/restore/purge.
          await this.refreshTrash({ recoverMoves: false, force: true })
          const current = await this.trashEntryFor(snapshot.sessionId)
          if (current === undefined || current.trashId !== snapshot.trashId) return 'stale'

          const artifact = join(current.path, ARTIFACT_DIR_NAME)
          const artifactExists = await this.pathExists(artifact)
          const targetExists = typeof current.originalPath === 'string' && current.originalPath.length > 0
            ? await this.pathExists(current.originalPath)
            : false
          const restoreMarkerExists = await this.pathExists(join(current.path, RESTORING_MARKER_FILE_NAME))
          const restorePending = current.restoreState === RESTORE_PENDING

          if (restorePending || restoreMarkerExists || (!artifactExists && targetExists)) {
            if (!targetExists) {
              this[OWNER_SERVICES].logger?.warn(
                `sessionDelete: startup recovery preserved "${current.trashId}": the restore target is missing`,
              )
              return 'preserved'
            }
            // A crash can happen after the restore move and before the manifest
            // is marked pending. Persist that state before replaying accounting.
            if (!restorePending && !restoreMarkerExists) {
              const marked = await this.markRestorePending(current)
              if (!marked) return 'preserved'
            }
            const result = await this.runRestore(current.sessionId)
            return result.restored === true ? 'restored' : 'preserved'
          }

          if (artifactExists && !targetExists && !restoreMarkerExists && !restorePending) {
            // The artifact is safely in trash. These operations are
            // idempotent, so replaying them closes the crash window between
            // moving the artifact and releasing the host-side records.
            const accountingComplete = await this.releaseWorkspaceAccounting(current.sessionId)
            // A committed Trash move is still reversible. Keep its projection
            // cache so the Session title remains available after a later Restore.
            return accountingComplete ? 'deleted' : 'preserved'
          }

          this[OWNER_SERVICES].logger?.warn(
            `sessionDelete: startup recovery preserved "${current.trashId}": artifact and original path are in an ambiguous state`,
          )
          return 'preserved'
        })

        if (outcome === 'deleted') deleted += 1
        else if (outcome === 'restored') restored += 1
        else if (outcome === 'preserved') preserved += 1
      } catch (error) {
        preserved += 1
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: startup recovery of "${snapshot.trashId}" failed; the entry was preserved: ${String(error)}`,
        )
      }
    }

    if (entries.length > examined) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: startup recovery processed ${examined} entries; ${entries.length - examined} remain for a later launch`,
      )
    }
    return { deleted, restored, preserved }
  },

  /**
   * Purge the trash entries that outlived the retention window.
   *
   * The sweep is bounded on purpose: it examines a limited number of entries
   * and purges a limited number of them, so a large trash can never turn one
   * request into a long stall. It runs at most once per interval, and the
   * call that triggers it does not wait longer than the sweep needs.
   * @returns the ids of the purged entries.
   */
  async sweepTrash() {
    const now = Date.now()
    if (this.sweepPromise !== undefined) return this.sweepPromise
    if (now - this.lastSweepAt < SWEEP_INTERVAL_MS) return []
    this.lastSweepAt = now
    this.sweepPromise = this.runSweep().finally(() => {
      this.sweepPromise = undefined
    })
    return this.sweepPromise
  },

  /**
   * The sweep proper; see {@link sweepTrash} for the policy.
   * @returns the ids of the purged entries.
   */
  async runSweep() {
    const entries = await this.readTrashEntries()
    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000
    const purged = []
    for (const entry of entries) {
      if (purged.length >= SWEEP_PURGE_LIMIT) break
      const deletedAt = Date.parse(entry.deletedAt)
      if (!Number.isFinite(deletedAt) || deletedAt >= cutoff) continue
      try {
        const didPurge = await this.runTrashOperation('purge', entry.sessionId, async () => {
          // The entry may have been restored or replaced while the sweep was
          // waiting for the per-session lock. Never purge a stale snapshot.
          await this.refreshTrash({ recoverMoves: false, force: true })
          const current = await this.trashEntryFor(entry.sessionId)
          if (current === undefined || current.trashId !== entry.trashId) return false
          const currentDeletedAt = Date.parse(current.deletedAt)
          if (!Number.isFinite(currentDeletedAt) || currentDeletedAt >= cutoff) return false
          const trashRoot = await this.resolveTrashRoot()
          if (trashRoot === undefined) throw new Error('The Session Store root is unavailable.')
          await assertSafeTrashEntryDirectory(trashRoot, current.path)
          await this.removeWithRetries(current.path, current.sessionId)
          const projectionRemoved = await this.removeProjectionCache(current.sessionId)
          const ownersReleased = await this.releaseAttachmentOwnersAfterPurge(current.sessionId)
          this.forgetTrashEntry(current.trashId)
          await this.audit('purge', current.sessionId, true, {
            mode: this.mode,
            partial: !projectionRemoved || ownersReleased === false,
          })
          return true
        })
        if (didPurge) purged.push(entry.sessionId)
      } catch (error) {
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: purging the expired trash entry "${entry.trashId}" failed: ${String(error)}`,
        )
        await this.audit('purge', entry.sessionId, false, {
          code: typeof error?.code === 'string' ? error.code : 'session-delete/io',
          mode: this.mode,
          attempts: Number.isSafeInteger(error?.details?.attempts) ? error.details.attempts : undefined,
        })
      }
    }
    return purged
  },

  /**
   * Remove a trash entry that could not be completed.
   *
   * The entry only holds a copy of an artifact that never left its original
   * place, so dropping it loses nothing.
   * @param path - the trash entry directory.
   */
  async discardTrashEntry(path) {
    try {
      await rm(path, { recursive: true, force: true })
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: removing the half-written trash entry failed: ${String(error)}`)
    }
  },
  }
}
