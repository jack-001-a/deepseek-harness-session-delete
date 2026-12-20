/**
 * Host Trash mutation and restore transaction methods.
 *
 * This module owns the recoverable Trash mutation path: per-Session
 * serialization, interrupted-move checks, artifact restoration, pending
 * accounting recovery, and permanent purge. It keeps the Host service API and
 * delegates artifact I/O, filesystem safety, workspace accounting and audit
 * through the same SessionDeleteService prototype.
 */
import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  readBoundedTransactionFile,
  snapshotArtifactIdentity,
  matchesArtifactIdentity,
  assertSafeTrashEntryDirectory,
  writeAtomicTransactionFile,
  samePath,
  isInside,
  resolveThroughExistingAncestors,
} from './session-filesystem.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createTrashTransactionMethods({
  SessionDeleteError,
  RESTORE_PENDING,
  TRASH_MOVE_PREPARING,
  COPYING_MARKER_FILE_NAME,
  ARTIFACT_DIR_NAME,
  RESTORING_MARKER_FILE_NAME,
  COPY_STAGE_SUFFIX,
  TRASH_MARKER_MAX_BYTES,
  MANIFEST_FILE_NAME,
  TRASH_MANIFEST_MAX_BYTES,
}) {
  class TrashTransactionMethods {
  /**
   * Put one trashed conversation back where it came from.
   *
   * The manifest names the original path, so that path is checked against the
   * store's root before anything is written: a tampered manifest must not be
   * able to place an artifact outside the session tree.
   * @param sessionId - durable Session identity.
   * @returns the restore outcome.
   */
  async restore(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SessionDeleteError(
        'session-delete/invalid-request',
        'sessionDelete: a session id is required',
      )
    }
    return this.runTrashOperation('restore', sessionId, () => this.runRestore(sessionId))
  }

  /**
   * Remove one trashed conversation for good.
   * @param sessionId - durable Session identity.
   * @returns the purge outcome.
   */
  async purge(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SessionDeleteError(
        'session-delete/invalid-request',
        'sessionDelete: a session id is required',
      )
    }
    return this.runTrashOperation('purge', sessionId, () => this.runPurge(sessionId))
  }

  /**
   * Run one trash mutation, joining a concurrent run of the same action.
   *
   * Two clicks on "Restore" must not move the same artifact twice, so the
   * second one joins the first.
   * @param action - the trash action, used as part of the key.
   * @param sessionId - durable Session identity.
   * @param run - the mutation to run once.
   * @returns the mutation's outcome.
   */
  async runTrashOperation(action, sessionId, run) {
    // One session has one filesystem artifact. Delete, restore and purge must
    // therefore share a lock: action-specific locks let a restore race a
    // retention purge and let a delete race a restore.
    const running = this.trashOps.get(sessionId)
    if (running !== undefined) {
      if (running.action === action) return running.promise
      // Different operations are serialized, not coalesced: after the current
      // mutation settles, re-evaluate the next operation against fresh state.
      return running.promise.catch(() => {}).then(() => this.runTrashOperation(action, sessionId, run))
    }
    const task = Promise.resolve().then(() => this.withProcessLock(sessionId, async () => {
      // Each process has its own index. Refresh from disk after acquiring the
      // shared lock so decisions cannot rely on another process's stale view.
      let entries = await this.refreshTrash({ recoverMoves: false, force: true })
      const preparingEntry = entries.find((entry) => entry.sessionId === sessionId && entry.moveState === TRASH_MOVE_PREPARING)
      if (preparingEntry !== undefined) {
        const markerPath = join(preparingEntry.path, COPYING_MARKER_FILE_NAME)
        const markerPresent = await lstat(markerPath)
          .then(() => true)
          .catch((error) => error?.code === 'ENOENT' ? false : true)
        if (!markerPresent) {
          if (!(await this.discardUnstartedTrashEntry(preparingEntry))) {
            throw new SessionDeleteError(
              'session-delete/recovery-pending',
              `sessionDelete: the unstarted Trash entry for "${sessionId}" could not be verified; its original and Trash paths were preserved`,
              { sessionId, trashId: preparingEntry.trashId, reason: 'unstarted-trash-entry-unverifiable' },
            )
          }
          entries = await this.refreshTrash({ recoverMoves: false, force: true })
        }
      }
      const interruptedMove = entries.find((entry) => entry.sessionId === sessionId)
      if (action !== 'move-recovery' && interruptedMove !== undefined && await this.pathExists(join(interruptedMove.path, COPYING_MARKER_FILE_NAME))) {
        const manifest = await this.readManifest(interruptedMove.path)
        const recovered = manifest !== undefined && await this.recoverTrashMove(interruptedMove.path, manifest)
        if (!recovered && await this.pathExists(interruptedMove.path)) {
          throw new SessionDeleteError(
            'session-delete/recovery-pending',
            `sessionDelete: the interrupted trash move for "${sessionId}" could not be verified; both paths were preserved and no further operation was attempted`,
            { sessionId, trashId: interruptedMove.trashId },
          )
        }
        await this.refreshTrash({ recoverMoves: false, force: true })
      }
      return run()
    }))
    const operation = { action, promise: task }
    this.trashOps.set(sessionId, operation)
    try {
      return await task
    } finally {
      if (this.trashOps.get(sessionId) === operation) this.trashOps.delete(sessionId)
    }
  }

  /**
   * Discard a Trash entry whose durable manifest proves the move never started.
   *
   * This runs under the per-session operation lock. The original path is
   * checked through its canonical parent and is never removed or modified.
   * Any marker, Trash artifact, missing source, unsafe path or unreadable
   * state causes a fail-closed refusal.
   *
   * @param entry - the preparing Trash entry from the Host-side index.
   * @returns whether the uncommitted entry was safely discarded.
   */
  async discardUnstartedTrashEntry(entry) {
    if (entry?.moveState !== TRASH_MOVE_PREPARING || typeof entry.path !== 'string') return false
    const manifest = await this.readManifest(entry.path)
    if (
      manifest === undefined ||
      manifest.sessionId !== entry.sessionId ||
      manifest.moveState !== TRASH_MOVE_PREPARING ||
      typeof manifest.originalPath !== 'string' ||
      manifest.originalPath.length === 0
    ) return false

    const exists = async (path) => {
      try {
        await lstat(path)
        return true
      } catch (error) {
        if (error?.code === 'ENOENT') return false
        // An unreadable path is not proof of absence.
        return true
      }
    }
    const [copying, restoring, artifact] = await Promise.all([
      exists(join(entry.path, COPYING_MARKER_FILE_NAME)),
      exists(join(entry.path, RESTORING_MARKER_FILE_NAME)),
      exists(join(entry.path, ARTIFACT_DIR_NAME)),
    ])
    if (copying || restoring || artifact) return false

    const storeRoot = this.storeRoot()
    if (storeRoot === undefined) return false
    let canonicalRoot
    let canonicalParent
    try {
      canonicalRoot = await realpath(storeRoot)
      canonicalParent = await resolveThroughExistingAncestors(dirname(manifest.originalPath))
    } catch {
      return false
    }
    const name = basename(manifest.originalPath)
    if (!name || !isInside(canonicalRoot, canonicalParent)) return false
    const original = join(canonicalParent, name)
    if (!isInside(canonicalRoot, original)) return false
    try {
      await lstat(original)
    } catch {
      // Only a positively observed original path is sufficient to discard
      // its preparation metadata; inaccessible and missing sources are kept.
      return false
    }

    try {
      const trashRoot = await this.resolveTrashRoot()
      if (trashRoot === undefined) return false
      await assertSafeTrashEntryDirectory(trashRoot, entry.path)
      await rm(entry.path, { recursive: true, force: true })
      this.forgetTrashEntry(entry.trashId)
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: discarded unstarted Trash entry "${entry.trashId}"; the original artifact was left in place`,
      )
      return true
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: discarding unstarted Trash entry "${entry.trashId}" failed; both paths were preserved: ${String(error)}`,
      )
      return false
    }
  }

  /**
   * The restore proper; see {@link restore} for the contract.
   *
   * The artifact comes back first: the host validates a reattachment against
   * the stored header, so the file has to be in its place before the workspace
   * can account for it again. The accounting is replayed from the manifest and
   * is best-effort: a reattachment failure leaves the files restored and the
   * entry in a pending state, so a repeated restore can finish the accounting
   * without copying anything twice. A restore interrupted after the move is
   * recognised the same way, which keeps the operation retryable.
   * @param sessionId - durable Session identity.
   * @returns the restore outcome.
   */
  async runRestore(sessionId) {
    // Preserve the stable unsafe-path contract when the Host cannot expose
    // the store root. Do this before reading the Trash index, whose safe
    // resolver intentionally refuses to inspect entries without that anchor.
    const root = this.storeRoot()
    if (root === undefined) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: this session store does not expose its storage root, so the original path of "${sessionId}" cannot be verified; nothing was restored`,
        { sessionId, reason: 'no-store-root' },
      )
    }
    const entry = await this.trashEntryFor(sessionId)
    if (entry === undefined) {
      throw new SessionDeleteError(
        'session-delete/not-found',
        `sessionDelete: session "${sessionId}" is not in the trash`,
        { sessionId },
      )
    }
    let trashRoot
    try {
      trashRoot = await this.resolveTrashRoot()
      if (trashRoot === undefined) throw new Error('The Session Store root is unavailable.')
      await assertSafeTrashEntryDirectory(trashRoot, entry.path)
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/trash-unavailable',
        `sessionDelete: the Trash entry for "${sessionId}" is no longer in a verified Trash directory; nothing was restored`,
        { sessionId, reason: error instanceof Error ? error.message : String(error) },
      )
    }
    let target = entry.originalPath
    if (typeof target !== 'string' || target.length === 0) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the trash entry of session "${sessionId}" names no path; nothing was restored`,
        { sessionId, reason: 'invalid-path' },
      )
    }
    // Do not compare the manifest path lexically with the configured root:
    // either side may use a filesystem alias (for example /var vs /private/var
    // or a Windows 8.3 path). The canonical checks below are authoritative.
    if (root !== undefined) {
      try {
        const canonicalRoot = await realpath(root)
        const canonicalTarget = await resolveThroughExistingAncestors(target)
        const canonicalParent = await resolveThroughExistingAncestors(dirname(target))
        if (
          !isInside(canonicalRoot, canonicalTarget) ||
          !isInside(canonicalRoot, canonicalParent)
        ) {
          throw new SessionDeleteError(
            'session-delete/unsafe-path',
            `sessionDelete: the original location of session "${sessionId}" resolves outside the session store; nothing was restored`,
            { sessionId, path: canonicalTarget, root: canonicalRoot, reason: 'symlink-escape' },
          )
        }
        if (samePath(dirname(canonicalTarget), canonicalRoot)) {
          throw new SessionDeleteError(
            'session-delete/unsafe-path',
            `sessionDelete: the original location of session "${sessionId}" resolves to a project directory, not a session; nothing was restored`,
            { sessionId, path: canonicalTarget, root: canonicalRoot, reason: 'unexpected-layout' },
          )
        }
        // The manifest may contain an old locator alias. Restore through the
        // canonical parent and preserve the final component as a link.
        target = join(canonicalParent, basename(target))
      } catch (error) {
        if (error instanceof SessionDeleteError) throw error
        throw new SessionDeleteError(
          'session-delete/unsafe-path',
          `sessionDelete: the original location of session "${sessionId}" could not be verified; nothing was restored`,
          { sessionId, path: target, root, reason: 'unverifiable-path', causeCode: error?.code },
        )
      }
    }
    const artifact = join(entry.path, ARTIFACT_DIR_NAME)
    const targetStat = await lstat(target).catch((error) =>
      error?.code === 'ENOENT' ? undefined : Promise.reject(error),
    )
    const targetExists = targetStat !== undefined
    const artifactExists = await this.pathExists(artifact)
    const restoreMarker = join(entry.path, RESTORING_MARKER_FILE_NAME)
    const restoreInProgress = await this.pathExists(restoreMarker)
    const staging = `${target}${COPY_STAGE_SUFFIX}`
    let restoreRecord
    if (restoreInProgress) {
      try {
        restoreRecord = JSON.parse(await readBoundedTransactionFile(restoreMarker, TRASH_MARKER_MAX_BYTES, 'restore marker'))
      } catch {
        throw new SessionDeleteError(
          'session-delete/io',
          `sessionDelete: the restore marker for session "${sessionId}" is unreadable; both copies were preserved`,
          { sessionId, path: restoreMarker, reason: 'invalid-restore-marker' },
        )
      }
      let recordTarget
      if (typeof restoreRecord?.target === 'string') {
        try {
          recordTarget = join(
            await resolveThroughExistingAncestors(dirname(restoreRecord.target)),
            basename(restoreRecord.target),
          )
        } catch {
          recordTarget = undefined
        }
      }
      if (
        restoreRecord?.sessionId !== sessionId ||
        typeof restoreRecord.target !== 'string' ||
        !samePath(recordTarget, target)
      ) {
        throw new SessionDeleteError(
          'session-delete/conflict',
          `sessionDelete: the restore marker for session "${sessionId}" does not match its original path; both copies were preserved`,
          { sessionId, path: restoreMarker, reason: 'restore-marker-mismatch' },
        )
      }
      const expectedTargetIdentity = restoreRecord.promotedIdentity ??
        (!artifactExists ? restoreRecord.sourceIdentity : undefined)
      if (
        targetStat !== undefined &&
        expectedTargetIdentity !== undefined &&
        !matchesArtifactIdentity(expectedTargetIdentity, targetStat)
      ) {
        throw new SessionDeleteError(
          'session-delete/conflict',
          `sessionDelete: the restored target of session "${sessionId}" was replaced; the Trash record was preserved`,
          { sessionId, path: target, reason: 'restore-target-replaced' },
        )
      }
    }
    if (
      targetExists &&
      entry.restoreState !== undefined &&
      entry.restoreIdentity !== undefined &&
      !matchesArtifactIdentity(entry.restoreIdentity, targetStat)
    ) {
      throw new SessionDeleteError(
        'session-delete/conflict',
        `sessionDelete: the restored target of session "${sessionId}" was replaced; the Trash record was preserved`,
        { sessionId, path: target, reason: 'restore-target-replaced' },
      )
    }
    // A completed move can be retried while accounting is pending. A marker
    // distinguishes that state from an unrelated file that occupied target.
    const alreadyMoved = targetExists && !artifactExists && (restoreInProgress || entry.restoreState !== undefined)
    if (targetExists && artifactExists) {
      if (!restoreInProgress || !(await this.artifactsMatch(artifact, target))) {
        throw new SessionDeleteError(
          'session-delete/conflict',
          `sessionDelete: the original location of session "${sessionId}" is occupied; both copies were preserved`,
          { sessionId, path: target, reason: 'restore-copy-conflict' },
        )
      }
      // The cross-device copy was promoted before the process stopped. Verify
      // byte-for-byte equality before dropping the trash-side source.
      if (restoreRecord !== undefined && restoreRecord.promotedIdentity === undefined) {
        restoreRecord = {
          ...restoreRecord,
          promotedIdentity: snapshotArtifactIdentity(targetStat),
        }
        await writeAtomicTransactionFile(
          restoreMarker,
          JSON.stringify(restoreRecord) + '\n',
          'restore marker',
          TRASH_MARKER_MAX_BYTES,
        )
      }
      await this.removeWithRetries(artifact, sessionId)
    } else if (targetExists && !alreadyMoved) {
      throw new SessionDeleteError(
        'session-delete/conflict',
        `sessionDelete: the original location of session "${sessionId}" is occupied; nothing was restored`,
        { sessionId, path: target },
      )
    }
    if (!targetExists && !artifactExists) {
      throw new SessionDeleteError(
        'session-delete/io',
        `sessionDelete: the trash entry of session "${sessionId}" holds no artifact; nothing was restored`,
        { sessionId, path: artifact, reason: 'missing-artifact' },
      )
    }
    if (!alreadyMoved && !(targetExists && artifactExists)) {
      try {
        await mkdir(dirname(target), { recursive: true })
        if (!restoreInProgress) {
          // Do not claim a pre-existing staging path: only a stage created
          // after this durable marker belongs to this restore transaction.
          if (await this.pathExists(staging)) {
            throw new SessionDeleteError(
              'session-delete/conflict',
              `sessionDelete: the restore staging path for session "${sessionId}" is already occupied`,
              { sessionId, path: staging, reason: 'restore-staging-occupied' },
            )
          }
          const sourceStat = await lstat(artifact)
          restoreRecord = {
            sessionId,
            target,
            sourceIdentity: snapshotArtifactIdentity(sourceStat),
          }
          await writeFile(restoreMarker, JSON.stringify(restoreRecord), { encoding: 'utf8', flag: 'wx' })
        } else {
          // A prior process may have stopped during cp(). The marker proves
          // this transaction reserved the staging path before it was created.
          await rm(staging, { recursive: true, force: true })
          if (restoreRecord.sourceIdentity === undefined) {
            restoreRecord = {
              ...restoreRecord,
              sourceIdentity: snapshotArtifactIdentity(await lstat(artifact)),
            }
            await writeAtomicTransactionFile(
              restoreMarker,
              JSON.stringify(restoreRecord) + '\n',
              'restore marker',
              TRASH_MARKER_MAX_BYTES,
            )
          }
        }
        await this.moveArtifact(artifact, target, {
          afterPromote: async (source) => {
            restoreRecord = {
              ...restoreRecord,
              promotedIdentity: snapshotArtifactIdentity(await lstat(target)),
            }
            await writeAtomicTransactionFile(
              restoreMarker,
              JSON.stringify(restoreRecord) + '\n',
              'restore marker',
              TRASH_MARKER_MAX_BYTES,
            )
            await this.removeWithRetries(source, sessionId)
          },
        })
      } catch (error) {
        throw new SessionDeleteError(
          'session-delete/io',
          `sessionDelete: restoring session "${sessionId}" failed: ${error instanceof Error ? error.message : String(error)}`,
          { sessionId, path: target },
        )
      }
    }
    // Keep the identity-bearing marker until reattachment succeeds or a
    // durable pending manifest takes over; otherwise a retry may lose the
    // proof that this is still the restored target.
    // The files are back; from here on every step reports rather than throws.
    // The store is asked for the header again so the reattachment and the
    // browser summary use the real stored header, not only the identifying
    // fields the manifest kept.
    let header = entry.header
    try {
      const snapshot = await this[OWNER_SERVICES].sessionPersistence.stat(sessionId)
      if (snapshot?.header) header = snapshot.header
    } catch {
      // The manifest header is the recorded truth when the store cannot read.
    }
    const restoredEntry = header === entry.header ? entry : { ...entry, header }
    const reattach = await this.reattachAccounting(restoredEntry, sessionId)
    const announced = reattach === undefined || reattach.reattached === true
      ? this.announceRestored(restoredEntry)
      : false
    const incomplete = reattach !== undefined && reattach.reattached === false
    if (incomplete) {
      // Keep the entry: it no longer holds an artifact, but it is the record a
      // repeated restore needs to finish the reattachment. It is marked so the
      // deletion path does not mistake it for a conversation still in the trash.
      const pendingPersisted = await this.markRestorePending(entry)
      if (pendingPersisted) {
        // The manifest now carries the destination identity; the marker is
        // redundant and can be removed. On write failure, keep it for retry.
        await rm(restoreMarker, { force: true }).catch(() => {})
      }
      await this.audit('restore', sessionId, true, {
        mode: this.mode,
        partial: true,
        code: 'session-delete/restore-incomplete',
      })
      return {
        sessionId,
        restored: true,
        mode: this.mode,
        reattached: false,
        needsRestart: true,
        reattachFailures: reattach.failures,
        ...(announced ? { announced: true } : {}),
      }
    }
    // The artifact is back in place, so a leftover manifest is only litter:
    // it must not turn a completed restore into a failure.
    try {
      await this.removeWithRetries(entry.path, sessionId)
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: removing the trash entry of session "${sessionId}" failed: ${String(error)}`,
      )
    }
    this.forgetTrashEntry(entry.trashId)
    await this.audit('restore', sessionId, true, { mode: this.mode })
    const outcome = { sessionId, restored: true, mode: this.mode }
    if (reattach !== undefined) {
      outcome.reattached = reattach.reattached
      if (reattach.reordered === false && reattach.reattached) outcome.reordered = false
      if (reattach.inferred === true) outcome.inferred = true
    }
    if (announced) outcome.announced = true
    return outcome
  }

  /**
   * Mark a trash entry as waiting for its accounting restore.
   *
   * The manifest is rewritten in place with the marker and the moment the
   * artifact went back, so the next restore (or the next launch) can tell a
   * half-finished restore from an occupied original location.
   * @param entry - the trash entry whose artifact is already back.
   */
  async markRestorePending(entry) {
    const manifestPath = join(entry.path, MANIFEST_FILE_NAME)
    const manifest = await this.readManifest(entry.path)
    if (manifest === undefined && await this.pathExists(manifestPath)) {
      this[OWNER_SERVICES].logger?.warn(
        'sessionDelete: refusing to replace an unreadable trash manifest for session "' + entry.sessionId + '"',
      )
      return false
    }
    let restoredStat
    try {
      restoredStat = await lstat(entry.originalPath)
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: the restored artifact of session "${entry.sessionId}" could not be identified: ${String(error)}`,
      )
      return false
    }
    const previous = manifest ?? {
      sessionId: entry.sessionId,
      originalPath: entry.originalPath,
      deletedAt: entry.deletedAt,
    }
    const restoreIdentity = snapshotArtifactIdentity(restoredStat)
    const next = {
      ...previous,
      restoreState: RESTORE_PENDING,
      restoreIdentity,
      restoredAt: new Date().toISOString(),
    }
    try {
      const root = await this.resolveTrashRoot()
      if (root === undefined) throw new Error('The verified trash root is unavailable.')
      await assertSafeTrashEntryDirectory(root, entry.path)
      await writeAtomicTransactionFile(
        join(entry.path, MANIFEST_FILE_NAME),
        JSON.stringify(next, null, 2) + '\n',
        'trash manifest',
        TRASH_MANIFEST_MAX_BYTES,
      )
      entry.restoreState = RESTORE_PENDING
      entry.restoreIdentity = restoreIdentity
      return true
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: marking the trash entry of session "${entry.sessionId}" as pending failed: ${String(error)}`,
      )
      return false
    }
  }

  /**
   * The purge proper; see {@link purge} for the contract.
   * @param sessionId - durable Session identity.
   * @returns the purge outcome.
   */
  async runPurge(sessionId) {
    const entry = await this.trashEntryFor(sessionId)
    if (entry === undefined) {
      throw new SessionDeleteError(
        'session-delete/not-found',
        `sessionDelete: session "${sessionId}" is not in the trash`,
        { sessionId },
      )
    }
    try {
      let trashRoot
      try {
        trashRoot = await this.resolveTrashRoot()
        if (trashRoot === undefined) throw new Error('The Session Store root is unavailable.')
        await assertSafeTrashEntryDirectory(trashRoot, entry.path)
      } catch (error) {
        throw new SessionDeleteError(
          'session-delete/trash-unavailable',
          `sessionDelete: the Trash entry for "${sessionId}" is no longer in a verified Trash directory; nothing was purged`,
          { sessionId, reason: error instanceof Error ? error.message : String(error) },
        )
      }
      await this.removeWithRetries(entry.path, sessionId)
      const projectionRemoved = await this.removeProjectionCache(sessionId)
      const ownersReleased = await this.releaseAttachmentOwnersAfterPurge(sessionId)
      this.forgetTrashEntry(entry.trashId)
      await this.audit('purge', sessionId, true, {
        mode: this.mode,
        partial: !projectionRemoved || ownersReleased === false,
      })
      return { sessionId, purged: true }
    } catch (error) {
      // Keep failed manual purges visible in the same bounded audit trail as
      // failed conversation deletions; never turn an audit failure into a
      // different purge outcome.
      await this.audit('purge', sessionId, false, {
        code: typeof error?.code === 'string' ? error.code : 'session-delete/io',
        mode: this.mode,
        attempts: Number.isSafeInteger(error?.details?.attempts) ? error.details.attempts : undefined,
      })
      throw error
    }
  }

  }
  return Object.fromEntries(
    Object.getOwnPropertyNames(TrashTransactionMethods.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => [name, TrashTransactionMethods.prototype[name]]),
  )
}
