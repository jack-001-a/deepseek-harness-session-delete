/**
 * Session workspace accounting and restored-session notifications.
 *
 * These methods snapshot and replay the Host workspace registry around
 * delete/restore. They deliberately do not own persistence or transaction
 * ordering; SessionDeleteService invokes them at the existing commit points.
 */
const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createWorkspaceAccountingMethods({ optionalService }) {
  return {
  /**
   * Release membership, saved order, pin and archive mark for one session.
   *
   * Every call is fail-soft and in a stable order: membership first, so the
   * row leaves the sidebar even when a later step throws.
   * @param sessionId - durable Session identity.
   */
  async releaseWorkspaceAccounting(sessionId) {
    const ctx = this[OWNER_SERVICES]
    const registry = optionalService(ctx, 'workspaceRegistry')
    if (!registry) return true
    let complete = true
    const attempt = async (label, run) => {
      try {
        await run()
      } catch (error) {
        complete = false
        ctx.logger?.warn(`sessionDelete: releasing ${label} for "${sessionId}" failed: ${String(error)}`)
      }
    }
    try {
      for (const workspace of registry.list()) {
        if (workspace.record?.sessionIds?.includes(sessionId)) {
          await attempt('workspace membership', () => workspace.detachSession(sessionId))
        }
      }
    } catch (error) {
      complete = false
      ctx.logger?.warn(`sessionDelete: listing workspace membership for "${sessionId}" failed: ${String(error)}`)
    }
    await attempt('pin', () => registry.unpinSession(sessionId))
    await attempt('archive mark', () => registry.unarchiveSession(sessionId))
    return complete
  },

  /**
   * Capture the workspace accounting a deletion is about to release.
   *
   * The restore is only useful when it can put the conversation back where the
   * sidebar expects it, and the host's own accounting is the only truth about
   * that: which workspace owned it, where in the ordered account it sat, and
   * whether it was pinned or archived. All of it is read before the deletion
   * releases it and written into the trash manifest, so a restore inside a
   * running app can rebuild it. History bootstrap only re-adopts unaccounted
   * sessions at startup, which is why a restore without this record leaves the
   * conversation invisible until the next launch.
   *
   * The values are read from the registry synchronously and every read is
   * fail-soft: losing one of them degrades the restore, never the deletion.
   * @param sessionId - durable Session identity.
   * @returns the recorded accounting, presence marks included.
   */
  captureAccounting(sessionId) {
    const registry = optionalService(this[OWNER_SERVICES], 'workspaceRegistry')
    // The empty record is not a missing one: its presence tells a future
    // restore that the accounting was captured, so nothing is inferred.
    const accounting = { member: false, pinned: false, archived: false }
    if (!registry) return accounting
    try {
      for (const workspace of registry.list()) {
        const ids = workspace?.record?.sessionIds
        if (!Array.isArray(ids) || !ids.includes(sessionId)) continue
        accounting.member = true
        if (typeof workspace.id === 'string') accounting.workspaceId = workspace.id
        // `attachSession` prepends, so the session that sat right after the
        // deleted one is the anchor that puts it back in its old slot.
        const next = ids[ids.indexOf(sessionId) + 1]
        if (typeof next === 'string') accounting.beforeSessionId = next
        // A session is accounted by at most one workspace (a registry
        // invariant), so the first match is the only match.
        break
      }
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: capturing workspace membership of "${sessionId}" failed: ${String(error)}`)
    }
    try {
      const pinned = registry.pinnedSessionIds
      if (Array.isArray(pinned) && pinned.includes(sessionId)) accounting.pinned = true
    } catch {
      // A registry that cannot report the pin set restores a session unpinned.
    }
    try {
      const archived = registry.archivedSessionIds
      if (Array.isArray(archived) && archived.includes(sessionId)) accounting.archived = true
    } catch {
      // A registry that cannot report the archive set restores a session
      // unarchived rather than failing the deletion.
    }
    return accounting
  },

  /**
   * Put a restored conversation back into the workspace accounting.
   *
   * Runs after the artifact is back in the store, because the host validates
   * `attachSession` against the stored header (its `cwd` must resolve to the
   * workspace path). The recorded order anchor is applied best-effort: the
   * conversation is already accounted even when the anchor has since been
   * deleted, and a missing anchor only costs its exact slot.
   *
   * A legacy manifest written before 0.4.0 carries no accounting record; for
   * those the header's `cwd` is used to find the owning workspace, which is
   * the same rule the startup bootstrap uses.
   * @param manifest - the trash entry's manifest.
   * @param sessionId - durable Session identity.
   * @returns the reattachment result, or undefined when there is nothing to attempt.
   */
  async reattachAccounting(manifest, sessionId) {
    const registry = optionalService(this[OWNER_SERVICES], 'workspaceRegistry')
    if (!registry) return undefined
    const accounting = manifest?.accounting
    const recorded = accounting !== undefined && accounting !== null && typeof accounting === 'object'
    if (recorded) {
      const member = accounting.member === true
      const pinned = accounting.pinned === true
      const archived = accounting.archived === true
      if (!member && !pinned && !archived) return undefined
      const result = { reattached: true, reordered: false, failures: [] }
      if (member) {
        const workspaceId = typeof accounting.workspaceId === 'string' ? accounting.workspaceId : undefined
        const workspace = workspaceId === undefined ? undefined : registry.get?.(workspaceId)
        if (workspace === undefined) {
          // The conversation stays on the disk with no sidebar row: history
          // bootstrap can re-adopt it from its cwd on the next launch.
          result.failures.push('workspace-missing')
        } else {
          try {
            await workspace.attachSession(sessionId)
            result.reordered = await this.reorderRestoredSession(
              workspace,
              sessionId,
              typeof accounting.beforeSessionId === 'string' ? accounting.beforeSessionId : undefined,
            )
          } catch (error) {
            this[OWNER_SERVICES].logger?.warn(
              `sessionDelete: reattaching session "${sessionId}" to its workspace failed: ${String(error)}`,
            )
            result.failures.push('workspace')
          }
        }
      }
      // Pinning and archival are mutually exclusive in the host registry, and
      // an archive write drops a pin. Replaying the recorded archive mark is
      // therefore enough; a pin is only replayed when it was not archived.
      if (archived) {
        try {
          await registry.archiveSession?.(sessionId)
        } catch (error) {
          this[OWNER_SERVICES].logger?.warn(`sessionDelete: re-archiving session "${sessionId}" failed: ${String(error)}`)
          result.failures.push('archive')
        }
      } else if (pinned) {
        try {
          await registry.pinSession?.(sessionId)
        } catch (error) {
          this[OWNER_SERVICES].logger?.warn(`sessionDelete: re-pinning session "${sessionId}" failed: ${String(error)}`)
          result.failures.push('pin')
        }
      }
      result.reattached = result.failures.length === 0
      return result
    }
    // Legacy entry: infer the owning workspace from the stored cwd the same
    // way the startup bootstrap does. Nothing is claimed when this host
    // exposes no resolver or the cwd matches no registered workspace.
    const cwd = typeof manifest?.header?.cwd === 'string' ? manifest.header.cwd : undefined
    if (cwd === undefined || typeof registry.resolveByPath !== 'function') return undefined
    const result = { reattached: true, reordered: false, failures: [], inferred: true }
    let workspace
    try {
      workspace = await registry.resolveByPath(cwd)
    } catch (error) {
      // The cwd directory itself is unreadable: nothing can be attached, and
      // only the restart bootstrap can decide later.
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: resolving the workspace of "${sessionId}" failed: ${String(error)}`)
      result.failures.push('workspace-unresolved')
      result.reattached = false
      return result
    }
    if (workspace === undefined || typeof workspace.attachSession !== 'function') {
      result.failures.push('workspace-missing')
      result.reattached = false
      return result
    }
    try {
      await workspace.attachSession(sessionId)
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: reattaching session "${sessionId}" by its cwd failed: ${String(error)}`)
      result.failures.push('workspace')
      result.reattached = false
    }
    return result
  },

  /**
   * Move a restored conversation back to its recorded display slot.
   *
   * `attachSession` prepends, and the host has no "insert after" operation, so
   * the anchor recorded at delete time (the session that was after the deleted
   * one) is used when it is still accounted. A missing anchor keeps the
   * conversation accounted at the front, which is a visible position; the
   * reorder is therefore a best-effort improvement, never a failure.
   * @param workspace - the workspace entity that now accounts the session.
   * @param sessionId - durable Session identity.
   * @param anchorId - the recorded session that sat after the deleted one.
   * @returns whether the recorded slot could be applied.
   */
  async reorderRestoredSession(workspace, sessionId, anchorId) {
    if (anchorId === undefined || typeof workspace.insertSessionBefore !== 'function') return false
    const ids = workspace.record?.sessionIds
    if (!Array.isArray(ids) || !ids.includes(anchorId)) return false
    try {
      await workspace.insertSessionBefore(sessionId, anchorId)
      return true
    } catch (error) {
      // The anchor may have been detached between the check and the write; the
      // conversation is still accounted, so this is only a lost position.
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: restoring the display slot of "${sessionId}" failed: ${String(error)}`,
      )
      return false
    }
  },

  /**
   * Announce a restored conversation to the browser.
   *
   * Deletion emits `api-session/removed`; the inverse is `api-session/added`,
   * which the shipped session list relays into the sidebar catalog. The Host's
   * own list state builds a truthful summary from the stored header, so no
   * title or message content is invented here. A host that cannot answer is
   * only logged: the files are already back, and a failed announcement must
   * never turn the restore into a failure.
   * @param manifest - the trash entry's manifest, carrying the stored header.
   * @returns whether the addition was announced.
   */
  announceRestored(manifest) {
    const controller = optionalService(this[OWNER_SERVICES], 'sessionController')
    const listState = controller?.listState
    const header = manifest?.header
    if (!listState || typeof header?.id !== 'string') return false
    let summary
    try {
      const live = optionalService(this[OWNER_SERVICES], 'sessions')?.get?.(header.id)
      if (live !== undefined && typeof listState.summaryFor === 'function') summary = listState.summaryFor(live)
    } catch {
      // Fall through to the stored-header summary.
    }
    if (summary === undefined && typeof listState.summarizeCold === 'function') {
      try {
        summary = listState.summarizeCold({ header })
      } catch (error) {
        this[OWNER_SERVICES].logger?.warn(`sessionDelete: summarizing the restored session "${header.id}" failed: ${String(error)}`)
      }
    }
    if (summary === undefined) return false
    try {
      this[OWNER_SERVICES].emit('api-session/added', summary)
      return true
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: announcing the restored session "${header.id}" failed: ${String(error)}`)
      return false
    }
  }
  }
}
