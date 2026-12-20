/**
 * Session capability discovery and attachment-cleanup preflight methods.
 *
 * This module reports the Host's current persistence/Trash capabilities and
 * determines whether the optional file-cleanup action can be offered. The
 * destructive cleanup inventory is still prepared under the existing
 * SessionDeleteService transaction lock and released by the delete workflow.
 */
const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createSessionCapabilityMethods({
  SessionDeleteError,
  prepareAttachmentCleanup,
}) {
  class SessionCapabilityMethods {
  /**
   * Build a complete attachment reference inventory and hold exclusive write
   * handles for every other stored Session until the selected deletion settles.
   */
  async prepareFileCleanup(sessionId) {
    const ctx = this[OWNER_SERVICES]
    const attachments = ctx.attachments
    const tracker = ctx.fileUploadTracker
    if (typeof attachments?.root !== 'string'
      || typeof attachments?.imageHostPath !== 'function'
      || typeof attachments?.fileHostPath !== 'function'
      || tracker?.installed !== 3
      || ctx.workspaceFileTracker?.installed !== 6
      || ctx.workspaceFileTracker?.observing !== true
      || typeof ctx.fs?.resolve !== 'function'
      || typeof ctx.fs?.contains !== 'function'
      || typeof ctx.fs?.stat !== 'function'
      || typeof ctx.fs?.deleteFile !== 'function') {
      throw new SessionDeleteError(
        'session-delete/files-unsupported',
        'sessionDelete: this Host does not expose the complete local attachment cleanup capabilities; nothing was changed',
        { sessionId, reason: 'provider-or-upload-tracking-unavailable' },
      )
    }
    let trashCount = 0
    try { trashCount = (await this.refreshTrash()).length } catch (error) {
      throw new SessionDeleteError(
        'session-delete/files-unsupported',
        'sessionDelete: the Trash inventory could not be verified; no files were removed',
        { sessionId, reason: 'trash-inventory-unavailable', causeName: error?.name },
      )
    }
    try {
      return await prepareAttachmentCleanup({
        sessionId,
        session: ctx.sessions.get(sessionId),
        persistence: ctx.sessionPersistence,
        agents: ctx.agents,
        tracker,
        workspaceFileTracker: ctx.workspaceFileTracker,
        trashCount,
      })
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/files-unsupported',
        error instanceof Error ? error.message : String(error),
        { sessionId, reason: 'attachment-inventory-incomplete', causeName: error?.name },
      )
    }
  }

  /**
   * Check whether the target can be safely cleaned without disrupting another
   * active Session. This is a read-only preflight; prepareFileCleanup repeats
   * the inventory and acquires write handles immediately before deletion.
   *
   * @param sessionId - the Session whose files may be removed.
   * @param persistence - the Host Session persistence provider.
   * @returns whether a complete, idle reference inventory can be established.
   */
  async canDescribeChatFileCleanup(sessionId, persistence) {
    const services = this[OWNER_SERVICES]
    const agents = services.agents
    const tracker = services.fileUploadTracker
    if (typeof sessionId !== 'string' || sessionId.length === 0
      || typeof persistence?.flush !== 'function'
      || typeof persistence?.list !== 'function'
      || typeof agents?.get !== 'function'
      || typeof tracker?.pendingFor !== 'function') return false

    try {
      await persistence.flush()
      const snapshots = await persistence.list()
      if (!Array.isArray(snapshots)) return false

      const sessionIds = new Set()
      for (const snapshot of snapshots) {
        const id = snapshot?.header?.id
        if (typeof id !== 'string' || id.length === 0 || sessionIds.has(id)) return false
        sessionIds.add(id)
      }

      // A new, not-yet-persisted target is valid only while the Host can still
      // resolve its live Session. Otherwise the requested target is ambiguous.
      if (!sessionIds.has(sessionId) && services.sessions?.get?.(sessionId) === undefined) return false

      for (const id of sessionIds) {
        const pendingUploads = tracker.pendingFor(id)
        if (!Number.isSafeInteger(pendingUploads) || pendingUploads < 0 || pendingUploads > 0) return false
        // The target Agent is expected: deletion owns its orderly disposal.
        // Any other active Agent could still publish a reference to shared files.
        if (id !== sessionId && agents.get(id) !== undefined) return false
      }
      const targetPendingUploads = tracker.pendingFor(sessionId)
      if (!Number.isSafeInteger(targetPendingUploads) || targetPendingUploads < 0 || targetPendingUploads > 0) return false
      return true
    } catch {
      // An incomplete or changing inventory must never become a UI promise.
      return false
    }
  }

  /**
   * The facts the browser needs before it offers the action.
   *
   * The method reads the store's own root and the trash directory, so the
   * count it reports is the count on the disk rather than a cached guess.
   * @param sessionId - the Session being confirmed, when called from its dialog.
   * @returns the capability description.
   */
  async describe(sessionId) {
    const persistence = this[OWNER_SERVICES].sessionPersistence
    const canLocate = typeof persistence?.stat === 'function' && this.storeRoot() !== undefined
    const canVerifyStoreRoot = await this.hasVerifiableStoreRoot()
    // A custom Trash root is usable only if its canonical location is outside
    // the Session Store and its final component is not a symlink.
    let hasTrash = false
    if (this.mode === 'trash' && canLocate && canVerifyStoreRoot) {
      try {
        hasTrash = (await this.resolveTrashRoot()) !== undefined
      } catch (error) {
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: the Trash location is unavailable: ${String(error)}`,
        )
      }
    }
    let trashCount = 0
    if (hasTrash) {
      // The index is refreshed rather than trusted: the browser asks what is
      // in the trash, and only the disk knows for sure.
      trashCount = (await this.refreshTrash()).length
    }
    const bindingDiagnostics = process.env.DSH_SESSION_DELETE_DIAGNOSTICS === '1'
      ? this[OWNER_SERVICES].inspectSessionControllerBinding?.()
      : undefined
    return {
      ...(bindingDiagnostics === undefined ? {} : { bindingDiagnostics }),
      // The store can name its artifacts, and the trash the mode needs is
      // derivable: otherwise a deletion could not be performed here at all.
      supported: canLocate && canVerifyStoreRoot && (this.mode === 'permanent' || hasTrash),
      mode: this.mode,
      // A store without a trash keeps nothing, so it has no retention window
      // to report; the browser must not offer the user a promise it cannot keep.
      retentionDays: hasTrash ? this.retentionDays : 0,
      canRestore: hasTrash,
      canListTrash: hasTrash,
      trashCount,
      canLocate,
      // File cleanup is offered only when the Trash is empty, local-provider
      // tracking is active, and the complete Session inventory contains no
      // other live Agent or pending upload. The delete path repeats the full
      // check and acquires write handles under the operation lock.
      canDeleteChatFiles: trashCount === 0
        && typeof this[OWNER_SERVICES].attachments?.root === 'string'
        && typeof this[OWNER_SERVICES].attachments?.imageHostPath === 'function'
        && typeof this[OWNER_SERVICES].attachments?.fileHostPath === 'function'
        && this[OWNER_SERVICES].fileUploadTracker?.installed === 3
        && this[OWNER_SERVICES].workspaceFileTracker?.installed === 6
        && this[OWNER_SERVICES].workspaceFileTracker?.observing === true
        && typeof this[OWNER_SERVICES].fs?.resolve === 'function'
        && typeof this[OWNER_SERVICES].fs?.contains === 'function'
        && typeof this[OWNER_SERVICES].fs?.stat === 'function'
        && typeof this[OWNER_SERVICES].fs?.deleteFile === 'function'
        && typeof persistence?.open === 'function'
        && typeof persistence?.flush === 'function'
        && typeof persistence?.list === 'function'
        && await this.canDescribeChatFileCleanup(sessionId, persistence),
    }
  }


  }
  return Object.fromEntries(
    Object.getOwnPropertyNames(SessionCapabilityMethods.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => [name, SessionCapabilityMethods.prototype[name]]),
  )
}
