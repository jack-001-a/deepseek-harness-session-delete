/**
 * Host Session deletion transaction methods.
 *
 * This module owns the Session deletion transaction from its Host entrypoints
 * through the durable artifact commit and fail-soft post-commit cleanup.
 * It preserves the Host prototype API and delegates Trash serialization,
 * filesystem movement, Host lifecycle, workspace accounting and audit to the
 * existing SessionDeleteService methods.
 */
const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createDeleteTransactionMethods({
  SessionDeleteError,
  optionalService,
  executeAttachmentCleanup,
  executeWorkspaceFileCleanup,
  releaseAttachmentCleanupPlan,
}) {
  class DeleteTransactionMethods {
  /**
   * Delete one conversation.
   *
   * Steps run in an order where only the artifact removal is irreversible,
   * and it runs before the accounting release: a failure there aborts with
   * the row still listed and retryable.
   * @param sessionId - durable Session identity.
   * @returns the deleted identity, what was removed, and surviving children.
   */
  async delete(sessionId, displayTitle, deleteFiles) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SessionDeleteError(
        'session-delete/invalid-request',
        'sessionDelete: a session id is required',
      )
    }
    if (deleteFiles === true && this.mode !== 'permanent') {
      throw new SessionDeleteError(
        'session-delete/files-unsupported',
        'sessionDelete: deleting chat attachments requires permanent conversation deletion; choose Delete chat instead of Move to Trash',
      )
    }
    return this.runTrashOperation('delete', sessionId, async () => {
      const fileCleanupPlan = deleteFiles === true ? await this.prepareFileCleanup(sessionId) : undefined
      try {
        return await this.runDelete(sessionId, { displayTitle, fileCleanupPlan })
      } finally {
        await releaseAttachmentCleanupPlan(fileCleanupPlan)
      }
    })
  }

  /**
   * Permanently remove a conversation even when the configured default is Trash.
   * Existing Trash entries are purged; live/stored sessions use the permanent
   * artifact-removal path. Opt-in file cleanup uses the inspected local
   * attachment provider and tracked Host FileSystem writes; shared or
   * unverifiable items are retained.
   */
  async deletePermanently(sessionId, displayTitle, deleteFiles) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SessionDeleteError(
        'session-delete/invalid-request',
        'sessionDelete: a session id is required',
      )
    }
    return this.runTrashOperation('delete-permanently', sessionId, async () => {
      let trashed = this.mode === 'trash' ? await this.trashEntryFor(sessionId) : undefined
      let restoredForCleanup = false
      // A recoverable transcript must first return to its store so its complete
      // attachment references can be inventoried before permanent deletion.
      if (deleteFiles === true && trashed !== undefined && trashed.restoreState === undefined) {
        const restored = await this.runRestore(sessionId)
        if (restored?.restored !== true) {
          throw new SessionDeleteError(
            'session-delete/files-unsupported',
            'sessionDelete: the trashed conversation could not be restored for attachment inventory; no files were removed',
            { sessionId },
          )
        }
        restoredForCleanup = true
        trashed = undefined
      }
      if (deleteFiles !== true && trashed !== undefined && trashed.restoreState === undefined) {
        return this.runPurge(sessionId)
      }

      let fileCleanupPlan
      try {
        fileCleanupPlan = deleteFiles === true ? await this.prepareFileCleanup(sessionId) : undefined
      } catch (error) {
        // A failed preflight must not silently turn the user's Trash item into
        // a restored conversation. Recreate the recoverable Trash entry before
        // returning the refusal.
        if (restoredForCleanup) {
          try { await this.runDelete(sessionId, { mode: 'trash', displayTitle }) }
          catch (rollbackError) {
            this[OWNER_SERVICES].logger?.warn(
              `sessionDelete: attachment cleanup preflight failed for "${sessionId}" and the restored chat could not be returned to Trash: ${String(rollbackError)}`,
            )
          }
        }
        throw error
      }

      try {
        const outcome = await this.runDelete(sessionId, {
          mode: 'permanent',
          displayTitle,
          fileCleanupPlan,
        })
        if (trashed?.restoreState !== undefined && outcome?.purged === true) {
          this.forgetTrashEntry(trashed.trashId)
          await this.discardTrashEntry(trashed.path)
        }
        return outcome
      } catch (error) {
        if (restoredForCleanup) {
          try { await this.runDelete(sessionId, { mode: 'trash', displayTitle }) }
          catch (rollbackError) {
            this[OWNER_SERVICES].logger?.warn(
              `sessionDelete: permanent deletion failed for "${sessionId}" and the restored chat could not be returned to Trash: ${String(rollbackError)}`,
            )
          }
        }
        throw error
      } finally {
        await releaseAttachmentCleanupPlan(fileCleanupPlan)
      }
    })
  }

  /**
   * The deletion proper; see {@link delete} for the ordering contract.
   * @param sessionId - durable Session identity.
   * @returns the deletion outcome.
   */
  async runDelete(sessionId, options = {}) {
    const ctx = this[OWNER_SERVICES]
    const mode = options.mode === 'permanent' ? 'permanent' : this.mode
    const displayTitle = typeof options.displayTitle === 'string'
      ? options.displayTitle.trim().slice(0, 512)
      : undefined

    // 0. A conversation that already sits in the trash is not an error:
    //    deleting it again reports the entry that already holds it, so a
    //    repeated click cannot fail the second time. An entry that only waits
    //    for its accounting is not holding anything: the conversation is back
    //    on the disk, so the deletion below runs as usual. A permanent store
    //    never takes this path: it must not report a trashed artifact as
    //    deleted while leaving it on the disk.
    const trashed = mode === 'trash' ? await this.trashEntryFor(sessionId) : undefined
    if (trashed !== undefined && trashed.restoreState === undefined) {
      // The artifact move is the durable commit point. If the process stopped
      // immediately afterwards, a retry must finish the idempotent workspace
      // cleanup. The projection cache is intentionally retained: this entry is
      // recoverable and Restore needs its title/list hints.
      await this.releaseWorkspaceAccounting(sessionId)
      const children = Array.isArray(trashed.children) ? trashed.children : []
      return {
        sessionId,
        removed: true,
        wasLive: false,
        stored: true,
        children,
        childrenCount: typeof trashed.childrenCount === 'number' ? trashed.childrenCount : children.length,
        mode: 'trash',
        trashed: true,
        trashId: trashed.trashId,
        purged: false,
      }
    }

    let hostWriteHandle
    try {
      // 1. Resolve the target: a live session, otherwise a stored one.
      const live = ctx.sessions.get(sessionId)
      const registeredAgent = optionalService(ctx, 'agents')?.get?.(sessionId)
      if (registeredAgent !== undefined && live === undefined) {
        throw new SessionDeleteError(
          'session-delete/live-owner-unavailable',
          `sessionDelete: Agent "${sessionId}" is still registered without its Session; nothing was removed`,
          { sessionId, reason: 'agent-without-session' },
        )
      }
      let header = live?.header
      let stored = false
      if (!header) {
        let snapshot
        try {
          snapshot = await ctx.sessionPersistence.stat(sessionId)
        } catch (error) {
          // A log this build cannot interpret is not a missing log; refuse with
          // its own code so the dialog does not claim the conversation is gone.
          throw new SessionDeleteError(
            'session-delete/unreadable',
            `sessionDelete: session "${sessionId}" could not be read: ${error instanceof Error ? error.message : String(error)}`,
            { sessionId },
          )
        }
        if (!snapshot?.header) {
          throw new SessionDeleteError(
            'session-delete/not-found',
            `sessionDelete: session "${sessionId}" was not found`,
            { sessionId },
          )
        }
        header = snapshot.header
        stored = true
      }

      // 2. Refuse while the conversation still owns running work. The same gate
      //    the shipped archive action uses, so the answer matches the UI's own.
      const activity = await ctx.waterfall(
        'workspace/session-activity',
        { sessionId },
        () => Promise.resolve([]),
      )
      const reported = Array.isArray(activity) ? activity : []
      if (reported.length > 0) {
        throw new SessionDeleteError(
          'session-delete/active',
          `sessionDelete: session "${sessionId}" is still running work; stop it before deleting`,
          {
            sessionId,
            activity: reported.map((entry) => (typeof entry?.kind === 'string' ? entry.kind : 'unknown')),
          },
        )
      }

      // 3. Preflight the storage capability before changing live Host state.
      //    The UI hides this action on unsupported providers, but Remote
      //    endpoints can still be called directly. Resolve and validate the
      //    per-session target now so a missing locator, unsafe path or
      //    unverified handle-backed layout cannot stop/detach a live Session
      //    before the request is refused. The path is checked again under the
      //    write lease immediately before the artifact mutation.
      const preflightArtifact = await this.resolveArtifact(header, sessionId)
      if (
        preflightArtifact !== undefined &&
        typeof ctx.sessionPersistence?.open === 'function' &&
        preflightArtifact.kind !== 'jsonl'
      ) {
        throw new SessionDeleteError(
          'session-delete/unsupported-store',
          'sessionDelete: this Host write-handle provider uses an artifact layout this plugin has not verified; nothing was removed',
          { sessionId, kind: preflightArtifact.kind, reason: 'unverified-host-lease-layout' },
        )
      }

      // 4. Children survive their parent: name them so the browser can say so.
      const { ids: children, count: childrenCount } = await this.listChildren(sessionId)

      // 5. Request any non-Session work to stop after the activity preflight.
      //    A running turn/job/subagent/schedule was refused above, not hidden.
      await ctx.parallel('workspace/session-stop', { sessionId }).catch(() => {})
      if (live) {
        const agents = optionalService(ctx, 'agents')
        const liveAgent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
        if (liveAgent !== undefined) {
          // Only the public AgentHandle owns the ordered loop → data close →
          // Agent detach → Session detach lifecycle. Never call private
          // detachEntered() on a live Agent: that leaks its scope and writer.
          await this.disposeLiveAgent(sessionId, liveAgent)
        } else {
          // A Session without an Agent still needs a durability barrier and
          // its exact SessionStore detach capability before the file can move.
          await ctx.sessions.flush(live)
          this.detachSession(sessionId)
        }
      }

      // 5b. On handle-based Hosts, wait for the just-detached live writer to
      //     release ownership, then acquire the provider's native write lease.
      //     A competing Harness process cannot append while the artifact moves.
      hostWriteHandle = await this.acquireHostWriteHandle(sessionId, {
        allowMissing: live !== undefined,
        retryOwned: live !== undefined,
      })
      if (hostWriteHandle?.header) header = hostWriteHandle.header

      // 5. Remove the stored conversation. This is the irreversible step; a
      //    session that never materialized has no artifact, which counts as
      //    success rather than failure.
      const removal = await this.removeStoredLog(
        header,
        sessionId,
        children,
        childrenCount,
        hostWriteHandle,
        mode,
        displayTitle,
      )
      // The artifact has left its original path. Release the Host lease now;
      // on POSIX permanent JSONL deletion the empty directory retains only the
      // stable session.lock inode, as required by the provider.
      await this.releaseHostWriteHandle(hostWriteHandle, sessionId)
      hostWriteHandle = undefined

      // The artifact is gone. Later cleanup remains fail-soft, but a failed
      // cleanup is recorded as partial so the audit trail distinguishes it
      // from a fully completed deletion.
      let cleanupPartial = false
      let fileCleanup

      // The opt-in file action is permitted only on permanent deletion. Its
      // preflight already pinned every other Session until this point.
      if (removal.purged === true && options.fileCleanupPlan !== undefined) {
        try {
          fileCleanup = await executeAttachmentCleanup(options.fileCleanupPlan, ctx.attachments)
          const workspaceCleanup = await executeWorkspaceFileCleanup(sessionId, ctx.workspaceFileTracker, ctx.fs)
          Object.assign(fileCleanup, workspaceCleanup)
          const retained = fileCleanup.retainedUnsafe + fileCleanup.retainedUnsafeWorkspaceFiles
            + fileCleanup.retainedSharedWorkspaceFiles
          if (retained > 0) cleanupPartial = true
          if (retained > 0) {
            ctx.logger?.warn(`sessionDelete: file cleanup for "${sessionId}" retained ${retained} shared or unverifiable item(s)`)
          }
        } catch (error) {
          cleanupPartial = true
          fileCleanup = {
            removedImages: 0,
            removedFiles: 0,
            retainedShared: 0,
            retainedUnsafe: options.fileCleanupPlan.targetRefs?.length ?? 0,
            removedWorkspaceFiles: 0,
            retainedSharedWorkspaceFiles: 0,
            retainedUnsafeWorkspaceFiles: ctx.workspaceFileTracker?.filesFor?.(sessionId)?.length ?? 0,
          }
          ctx.logger?.warn(`sessionDelete: conversation "${sessionId}" was deleted, but attachment cleanup failed safely: ${String(error)}`)
        }
      }

      // Only an irreversible artifact removal releases attachment owners.
      // Moving a transcript to Trash keeps it restorable, so it keeps its owners.
      if (removal.purged === true) {
        const ownersReleased = await this.releaseAttachmentOwnersAfterPurge(sessionId)
        if (ownersReleased === false) cleanupPartial = true
      }

      // 6. Release the durable workspace accounting. Fail-soft: the artifact
      //    is already gone, so a stale membership must not fail the deletion.
      const accountingReleased = await this.releaseWorkspaceAccounting(sessionId)
      if (!accountingReleased) cleanupPartial = true

      // 7. A recoverable Trash move retains the projection cache so a later
      //    cold Session list can still show the original title after Restore.
      //    Only irreversible removal may discard that metadata.
      if (mode === 'permanent' || removal.purged === true) {
        const projectionRemoved = await this.removeProjectionCache(sessionId)
        if (!projectionRemoved) cleanupPartial = true
      }

      // 8. A live session announces its own removal through `session/disposed`;
      //    a stored one has no such event. Listener errors cannot undo the
      //    filesystem commit, so preserve success and audit them as partial.
      if (!live) {
        try {
          ctx.emit('api-session/removed', sessionId)
        } catch (error) {
          cleanupPartial = true
          ctx.logger?.warn(`sessionDelete: announcing removal of "${sessionId}" failed after the artifact was removed: ${String(error)}`)
        }
      }

      await this.audit('delete', sessionId, true, {
        children: childrenCount,
        mode,
        partial: cleanupPartial,
        ...(fileCleanup === undefined ? {} : { fileCleanup }),
      })

      return {
        sessionId,
        removed: removal.removed,
        wasLive: live !== undefined,
        stored,
        children,
        childrenCount,
        mode,
        trashed: removal.trashed,
        ...(removal.trashId === undefined ? {} : { trashId: removal.trashId }),
        purged: removal.purged,
        ...(fileCleanup === undefined ? {} : { fileCleanup }),
      }
    } catch (error) {
      // A failed attempt is part of the trail: the operator must be able to
      // see that a deletion was refused and why.
      await this.audit('delete', sessionId, false, {
        code: typeof error?.code === 'string' ? error.code : 'session-delete/io',
        mode,
        attempts: Number.isSafeInteger(error?.details?.attempts) ? error.details.attempts : undefined,
      })
      throw error
    } finally {
      await this.releaseHostWriteHandle(hostWriteHandle, sessionId)
    }
  }
  }
  return Object.fromEntries(
    Object.getOwnPropertyNames(DeleteTransactionMethods.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => [name, DeleteTransactionMethods.prototype[name]]),
  )
}
