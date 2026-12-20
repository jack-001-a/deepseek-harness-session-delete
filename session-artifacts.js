/**
 * Host Session artifact resolution and movement methods.
 *
 * This module owns the filesystem-facing half of a Session transaction:
 * resolving the persistence provider's locator against the trusted store
 * root, moving artifacts into Trash, handling cross-device promotion, and
 * enforcing bounded removal retries. Transaction ordering and workspace
 * accounting remain on SessionDeleteService.
 */
import {
  cp,
  lstat,
  mkdir,
  opendir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  compareArtifactTrees,
  prepareSafeTrashRoot,
  validateTrashRootOutsideStore,
  writeAtomicTransactionFile,
  samePath,
  isInside,
  resolveThroughExistingAncestors,
} from './session-filesystem.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createSessionArtifactMethods({
  SessionDeleteError,
  REMOVABLE_KINDS,
  ARTIFACT_DELETE_ENTRY_LIMIT,
  ARTIFACT_DIR_NAME,
  COPYING_MARKER_FILE_NAME,
  COPY_STAGE_SUFFIX,
  HOST_WRITE_LOCK_FILE_NAME,
  MANIFEST_FILE_NAME,
  REMOVE_ATTEMPTS,
  TRASH_DIR_NAME,
  TRASH_MANIFEST_MAX_BYTES,
  TRASH_MOVE_IN_PROGRESS,
  TRASH_MOVE_PREPARING,
  TRASH_NAME_ATTEMPTS,
  isRetryableRemoveFailure,
  delay,
  removeRetryDelay,
  trashEntryName,
  reducedHeader,
}) {
  return {
  /**
   * The artifact one stored session owns, and the tree it must live in.
   *
   * The store owns the on-disk layout, so its own locator names the artifact.
   * The shipped JSONL backend names the log file inside a per-session
   * directory and reports `kind: 'jsonl'`; the artifact that may be removed
   * is that session directory, because it also holds the write-lease lock
   * file. A backend that names a directory or a file outright is honoured as
   * it is.
   *
   * Three rules keep this safe:
   *
   *  - only the kinds this build understands may be removed; an unknown kind
   *    is a store this build does not understand, and it must never be
   *    widened into a directory removal;
   *  - the resolved target must lie strictly inside the store's own root, so
   *    a locator naming an unrelated tree is refused instead of erased;
   *  - widening a log file into its session directory additionally requires
   *    that directory to sit exactly one level below a project directory of
   *    the store root, which is the layout the store itself documents.
   *
   * The root comes from the store (`sessionPersistence.config.root`), never from the
   * located path: a root derived from the located path would define both
   * sides of the containment check and make it vacuous.
   * @param header - the stored session header.
   * @param sessionId - durable Session identity, for diagnostics.
   * @returns the removal target, or undefined when the store names no artifact.
   */
  async resolveArtifact(_header, sessionId) {
    const persistence = this[OWNER_SERVICES].sessionPersistence
    let snapshot

    if (typeof persistence?.stat !== 'function') {
      throw new SessionDeleteError(
        'session-delete/unsupported-store',
        'sessionDelete: this Host does not expose the required DSH 0.3 SessionPersistence stat() API',
        { sessionId, reason: 'missing-stat' },
      )
    }
    try {
      snapshot = await persistence.stat(sessionId)
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/unreadable',
        `sessionDelete: the Host could not inspect session "${sessionId}" before deletion; nothing was removed`,
        { sessionId, reason: 'stat-failed', causeName: error?.name },
      )
    }

    if (
      typeof snapshot?.header?.id === 'string' &&
      snapshot.header.id !== sessionId
    ) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the persistence snapshot identity did not match session "${sessionId}"; nothing was removed`,
        { sessionId, reason: 'identity-mismatch' },
      )
    }

    const location = snapshot?.location

    if (location === undefined || location === null) {
      // A 0.3 JSONL snapshot without location is an unmaterialized pending
      // Session: it has no filesystem artifact to move. A materialized snapshot
      // carries sizeBytes, so an omitted location there is not treated as safe.
      if (
        typeof persistence?.stat === 'function' &&
        this.storeRoot() !== undefined &&
        snapshot !== undefined &&
        snapshot?.header?.id === sessionId &&
        snapshot?.sizeBytes === undefined
      ) {
        return undefined
      }
      throw new SessionDeleteError(
        'session-delete/unsupported-store',
        'sessionDelete: this session store does not expose a verifiable per-session artifact location',
        { sessionId, reason: 'missing-location' },
      )
    }

    const raw = location?.path
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the session store named an unusable artifact path for "${sessionId}"`,
        { sessionId, reason: 'invalid-path' },
      )
    }
    const kind = typeof location?.kind === 'string' ? location.kind : ''
    if (!REMOVABLE_KINDS.has(kind)) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the session store named an unknown artifact kind "${kind}" for "${sessionId}"; nothing was removed`,
        { sessionId, kind, reason: 'unknown-kind' },
      )
    }
    // `resolve` collapses a trailing separator, a relative path and every
    // `..` segment, so the comparison below always sees one canonical form.
    const resolved = resolve(raw)
    const root = this.storeRoot()
    const target = kind === 'jsonl' ? dirname(resolved) : resolved
    if (root === undefined) {
      // The store root is the trust anchor for every destructive path. A
      // located path is not sufficient evidence on its own, even when it
      // names a file or directory directly rather than a JSONL log.
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: this session store does not expose its storage root, so the artifact of "${sessionId}" cannot be verified; nothing was removed`,
        { sessionId, kind, reason: 'no-store-root' },
      )
    }
    if (!isInside(root, target)) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the artifact of "${sessionId}" lies outside the session store; nothing was removed`,
        { sessionId, kind, path: target, root, reason: 'outside-store' },
      )
    }
    if (kind === 'jsonl' && !samePath(dirname(dirname(target)), root)) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the artifact of "${sessionId}" is not a session directory of the session store; nothing was removed`,
        { sessionId, kind, path: target, root, reason: 'unexpected-layout' },
      )
    }
    if (kind === 'dir' && samePath(dirname(target), root)) {
      // A direct child of the store root is a project directory holding many
      // conversations, never one conversation's own directory.
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the artifact of "${sessionId}" is not a session directory of the session store; nothing was removed`,
        { sessionId, kind, path: target, root, reason: 'unexpected-layout' },
      )
    }
    // Lexical containment is necessary but not sufficient: a path component
    // below the store root may be a symlink to a directory outside the store.
    // Resolve existing components before any destructive operation.
    let canonicalRoot
    let canonicalTarget
    let canonicalParent
    try {
      canonicalRoot = await realpath(root)
      canonicalTarget = await resolveThroughExistingAncestors(target)
      // Resolve the parent separately so the final component remains a
      // symlink (if it is one) and can be unlinked as a link. Operations must
      // not later traverse a replaceable alias in an ancestor directory.
      canonicalParent = await resolveThroughExistingAncestors(dirname(target))
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the artifact of "${sessionId}" could not be verified against the session store; nothing was removed`,
        { sessionId, kind, path: target, root, reason: 'unverifiable-path', causeCode: error?.code },
      )
    }
    if (
      !isInside(canonicalRoot, canonicalTarget) ||
      (!samePath(canonicalRoot, canonicalParent) && !isInside(canonicalRoot, canonicalParent))
    ) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the artifact of "${sessionId}" resolves outside the session store; nothing was removed`,
        { sessionId, kind, path: canonicalTarget, root: canonicalRoot, reason: 'symlink-escape' },
      )
    }
    if (kind === 'jsonl' && !samePath(dirname(dirname(canonicalTarget)), canonicalRoot)) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the artifact of "${sessionId}" resolves to an unexpected session layout; nothing was removed`,
        { sessionId, kind, path: canonicalTarget, root: canonicalRoot, reason: 'unexpected-layout' },
      )
    }
    if (kind === 'dir' && samePath(dirname(canonicalTarget), canonicalRoot)) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        `sessionDelete: the artifact of "${sessionId}" resolves to a project directory, not a session; nothing was removed`,
        { sessionId, kind, path: canonicalTarget, root: canonicalRoot, reason: 'unexpected-layout' },
      )
    }
    // Use the canonical parent for filesystem operations while preserving
    // the final path component. rename()/rm() then operate on a final symlink
    // itself rather than following it, and cannot be redirected by swapping
    // the locator's intermediate symlink aliases after this check.
    return { target: join(canonicalParent, basename(target)), root: canonicalRoot, kind }
  },

  /**
   * The session store's own root directory, when it exposes one.
   *
   * DSH 0.3 exposes the trusted provider root through the public
   * `sessionPersistence.config.root` field.
   * @returns the absolute store root, or undefined when the store exposes none.
   */
  storeRoot() {
    const persistence = this[OWNER_SERVICES].sessionPersistence
    let exposed
    try {
      exposed = persistence?.config?.root
    } catch {
      return undefined
    }
    if (typeof exposed !== 'string' || exposed.length === 0) return undefined
    try {
      return resolve(exposed)
    } catch {
      return undefined
    }
  },

  /** Whether the store root exists and resolves to a directory the plugin can verify. */
  async hasVerifiableStoreRoot() {
    const root = this.storeRoot()
    if (root === undefined) return false
    try {
      const canonical = await realpath(root)
      return (await stat(canonical)).isDirectory()
    } catch {
      return false
    }
  },

  /**
   * The directory that holds trashed artifacts and the audit trail.
   *
   * The trash lives beside the session store, never inside it: the store
   * lists every directory under its root as a candidate project, so a trash
   * inside the tree would be read back as live conversations. The default is
   * therefore `<parent of the store root>/.trash`, and an explicit
   * `trashRoot` configuration overrides it.
   * @returns the absolute trash root, or undefined when it cannot be derived.
   */
  trashRoot() {
    if (this.configuredTrashRoot !== undefined) return resolve(this.configuredTrashRoot)
    const root = this.storeRoot()
    if (root === undefined) return undefined
    return join(dirname(root), TRASH_DIR_NAME)
  },

  /**
   * Resolve the configured Trash location without trusting lexical paths.
   * Reads validate an existing root without creating it; mutations may create
   * it only after the canonical outside-the-store check has succeeded.
   * @param options.create - whether the root should be created when missing.
   * @returns the canonical Trash root, or undefined when the store is unknown.
   */
  async resolveTrashRoot({ create = false } = {}) {
    const root = this.trashRoot()
    const storeRoot = this.storeRoot()
    if (root === undefined || storeRoot === undefined) return undefined

    const validated = await validateTrashRootOutsideStore(root, storeRoot)
    if (!create) return validated

    // Use the canonical candidate, not the configured alias, so a symlinked
    // parent cannot be swapped between validation and directory creation.
    const prepared = await prepareSafeTrashRoot(validated)
    const verified = await validateTrashRootOutsideStore(prepared, storeRoot)
    if (!samePath(prepared, verified)) {
      throw new Error('The Trash root changed while it was being created.')
    }
    return verified
  },

  /**
   * Remove one session's stored artifact.
   *
   * The removal is the one irreversible step of a deletion. In trash mode the
   * artifact is relocated instead of erased, so the outcome reports both what
   * happened and where the artifact went.
   * @param header - the stored session header.
   * @param sessionId - durable Session identity, for diagnostics.
   * @param children - the capped child ids to record in the manifest.
   * @param childrenCount - the true child count to record in the manifest.
   * @param accounting - the workspace accounting captured before the release.
   * @returns what happened to the artifact.
   */
  async removeStoredLog(header, sessionId, children = [], childrenCount = children.length, hostWriteHandle, mode = this.mode, displayTitle) {
    const artifact = await this.resolveArtifact(header, sessionId)
    if (artifact === undefined) {
      return { removed: false, trashed: false, purged: false }
    }
    // A session created but never materialized has no artifact; `rm` would
    // report success for a path that never existed, which would overstate the
    // outcome. Nothing on disk is still a successful deletion.
    if (!(await this.pathExists(artifact.target))) {
      return { removed: false, trashed: false, purged: false }
    }
    // Only the shipped JSONL layout has been verified against the Host's
    // session.lock lifecycle. Unknown file/dir providers fail closed rather
    // than having their private lease layout moved or unlinked speculatively.
    if (hostWriteHandle !== undefined && artifact.kind !== 'jsonl') {
      throw new SessionDeleteError(
        'session-delete/unsupported-store',
        'sessionDelete: this Host write-handle provider uses an artifact layout this plugin has not verified; nothing was removed',
        { sessionId, kind: artifact.kind, reason: 'unverified-host-lease-layout' },
      )
    }
    if (mode === 'trash') {
      const entry = await this.moveToTrash(artifact, sessionId, header, children, childrenCount, displayTitle)
      return { removed: true, trashed: true, trashId: entry.trashId, purged: false }
    }
    if (hostWriteHandle !== undefined && process.platform !== 'win32') {
      // The POSIX provider locks the inode at <session-dir>/session.lock and
      // explicitly requires that file to survive release. Delete every other
      // entry while the write handle is held; after close the directory is
      // merely an empty, unlistable shell containing the stable lease inode.
      const lockPath = join(artifact.target, HOST_WRITE_LOCK_FILE_NAME)
      let lockStat
      try {
        lockStat = await lstat(lockPath)
      } catch (error) {
        throw new SessionDeleteError(
          'session-delete/unsupported-store',
          'sessionDelete: the POSIX Host write lease file is missing; nothing was removed',
          { sessionId, path: lockPath, reason: 'missing-host-write-lock', causeCode: error?.code },
        )
      }
      if (!lockStat.isFile() || lockStat.isSymbolicLink()) {
        throw new SessionDeleteError(
          'session-delete/unsafe-path',
          'sessionDelete: the Host write lease path is not a regular file; nothing was removed',
          { sessionId, path: lockPath, reason: 'invalid-host-write-lock' },
        )
      }
      // Enumerate before deleting so an over-limit directory is refused
      // without partially removing its contents. Retain only a bounded list.
      const names = []
      const directory = await opendir(artifact.target)
      let examined = 0
      for await (const entry of directory) {
        examined += 1
        if (examined > ARTIFACT_DELETE_ENTRY_LIMIT) {
          throw new SessionDeleteError(
            'session-delete/unsupported-store',
            'sessionDelete: the session artifact directory exceeds the safe entry limit; nothing was removed',
            { sessionId, limit: ARTIFACT_DELETE_ENTRY_LIMIT, reason: 'artifact-entry-limit' },
          )
        }
        if (entry.name !== HOST_WRITE_LOCK_FILE_NAME) names.push(entry.name)
      }
      for (const name of names) {
        await this.removeWithRetries(join(artifact.target, name), sessionId)
      }
      return { removed: true, trashed: false, purged: true }
    }
    await this.removeWithRetries(artifact.target, sessionId)
    return { removed: true, trashed: false, purged: true }
  },

  /**
   * Remove one artifact path, retrying only transient failures.
   *
   * A writer that is still closing can recreate the artifact, so transient
   * failures are retried with back-off instead of failing the deletion.
   * @param target - absolute artifact path (session directory or file).
   * @param sessionId - durable Session identity, for diagnostics.
   */
  async removeWithRetries(target, sessionId) {
    let lastFailure
    let attempts = 0
    for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt++) {
      attempts += 1
      try {
        await this.removeArtifact(target)
        // A successful rm() call is not enough to claim deletion: providers,
        // test doubles, or a concurrent filesystem mutation can leave an entry
        // at the requested path. Confirm absence before releasing accounting.
        // Treat an unverifiable postcondition as a hard failure; do not retry
        // against a path that may now belong to a different artifact.
        if (await this.pathExists(target)) {
          const error = new Error('The filesystem entry still exists or its absence could not be verified after removal.')
          error.code = 'EIO'
          throw error
        }
        return
      } catch (error) {
        lastFailure = error
        // `force: true` already ignores ENOENT, so a non-transient failure
        // means retrying cannot help: report it instead of burning the budget.
        if (!isRetryableRemoveFailure(error)) break
        if (attempt < REMOVE_ATTEMPTS - 1) await delay(removeRetryDelay(attempt))
      }
    }
    const reason = lastFailure instanceof Error ? lastFailure.message : String(lastFailure)
    throw new SessionDeleteError(
      'session-delete/io',
      `sessionDelete: removing the log of session "${sessionId}" failed: ${reason}`,
      { sessionId, path: target, attempts },
    )
  },

  /**
   * Compare two artifact trees without following symlinks.
   *
   * This is used only to resolve a restore interrupted after a cross-device
   * copy was promoted but before its trash-side source was removed. Unknown
   * special files fail closed, preserving both copies.
   * @param left - the trash-side artifact.
   * @param right - the restored artifact.
   * @returns whether both trees have identical names, types and contents.
   */
  async artifactsMatch(left, right) {
    return compareArtifactTrees(left, right, { entries: 0 })
  },

  /**
   * Move one artifact into the trash and describe it.
   *
   * The manifest is written before the artifact moves, so a failure leaves the
   * original exactly as it was: the trash entry is removed again and the
   * deletion fails with `session-delete/io`. After the move the original
   * path is verified to be gone; a source that survived the move is removed
   * with the ordinary retry policy.
   * @param artifact - the resolved removal target.
   * @param sessionId - durable Session identity.
   * @param header - the stored session header.
   * @param children - the capped child ids to record.
   * @param childrenCount - the true child count to record.
   * @param accounting - the captured workspace accounting, when there is any.
   * @returns the trash entry that now holds the artifact.
   */
  async moveToTrash(artifact, sessionId, header, children, childrenCount, displayTitle) {
    const root = this.trashRoot()
    if (root === undefined) {
      throw new SessionDeleteError(
        'session-delete/trash-unavailable',
        `sessionDelete: no trash directory could be derived for the session store; nothing was removed`,
        { sessionId, reason: 'no-trash-root' },
      )
    }
    let safeRoot
    try {
      safeRoot = await this.resolveTrashRoot({ create: true })
      if (safeRoot === undefined) throw new Error('The Session Store root is unavailable.')
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/trash-unavailable',
        `sessionDelete: the trash directory "${root}" could not be created or verified; nothing was removed`,
        { sessionId, path: root, reason: error instanceof Error ? error.message : String(error) },
      )
    }
    // A pending-accounting entry from an earlier, half-finished restore holds
    // no artifact. A fresh deletion of the same id supersedes it, so it is
    // dropped instead of leaving a second, stale entry behind.
    const pending = this.trashBySession.get(sessionId)
    if (pending !== undefined && pending.restoreState !== undefined) {
      this.forgetTrashEntry(pending.trashId)
      await this.discardTrashEntry(pending.path)
    }
    const stamp = this.nextStamp()
    const entry = await this.createTrashEntry(safeRoot, sessionId, stamp)
    const { trashId, path: entryPath } = entry
    // Capture after stop/detach and Host write-lease acquisition, as close to
    // the durable artifact move as possible. Capturing before those awaits can
    // miss a pin/archive/order change that the Host committed while stopping.
    const accounting = this.mode === 'trash' ? this.captureAccounting(sessionId) : undefined
    const manifest = {
      sessionId,
      originalPath: artifact.target,
      deletedAt: stamp.iso,
      header: reducedHeader(header),
      ...(typeof displayTitle === 'string' && displayTitle.length > 0 ? { displayTitle } : {}),
      children,
      childrenCount,
      mode: this.mode,
      // This state distinguishes durable entry preparation from a move that
      // may already have changed the source/destination filesystem state.
      moveState: TRASH_MOVE_PREPARING,
      // Presence marks "captured": a manifest without this field predates
      // 0.4.0 and is restored with a best-effort workspace inference instead.
      ...(accounting === undefined ? {} : { accounting }),
    }
    try {
      await writeFile(join(entryPath, MANIFEST_FILE_NAME), JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    } catch (error) {
      await this.discardTrashEntry(entryPath)
      throw new SessionDeleteError(
        'session-delete/io',
        `sessionDelete: preparing the trash entry for session "${sessionId}" failed: ${error instanceof Error ? error.message : String(error)}`,
        { sessionId, path: entryPath },
      )
    }
    const markerPath = join(entryPath, COPYING_MARKER_FILE_NAME)
    try {
      const sourceStat = await lstat(artifact.target)
      await writeFile(
        markerPath,
        JSON.stringify({
          dev: sourceStat.dev,
          ino: sourceStat.ino,
          isDirectory: sourceStat.isDirectory(),
          size: sourceStat.size,
          mtimeMs: sourceStat.mtimeMs,
        }),
        { encoding: 'utf8', flag: 'wx' },
      )
      const movingManifest = { ...manifest, moveState: TRASH_MOVE_IN_PROGRESS }
      await writeAtomicTransactionFile(
        join(entryPath, MANIFEST_FILE_NAME),
        JSON.stringify(movingManifest, null, 2) + '\n',
        'trash manifest',
        TRASH_MANIFEST_MAX_BYTES,
      )
      Object.assign(manifest, movingManifest)
      const tombstone = join(dirname(artifact.target), `.session-delete-${trashId}.moving`)
      await this.moveArtifact(artifact.target, join(entryPath, ARTIFACT_DIR_NAME), {
        afterPromote: async (source) => {
          // Rename on the source volume is atomic. If removal is interrupted,
          // recovery can safely finish deleting this private tombstone.
          await rename(source, tombstone)
          await this.removeWithRetries(tombstone, sessionId)
        },
      })
      await this.recoverTrashMove(entryPath, manifest)
    } catch (error) {
      const copiedArtifact = await this.pathExists(join(entryPath, ARTIFACT_DIR_NAME))
      if (copiedArtifact) {
        // The destination was atomically promoted before a later step failed.
        // Keep the marker and both paths so the next refresh can finish safely.
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: the trash move of "${sessionId}" needs recovery; its source and destination were preserved`,
        )
      } else {
        // No complete artifact was promoted, so the original is still the
        // only authoritative copy. Removing the entry also drops any partial.
        await this.discardTrashEntry(entryPath)
      }
      throw new SessionDeleteError(
        'session-delete/io',
        `sessionDelete: moving the log of session "${sessionId}" into the trash failed: ${error instanceof Error ? error.message : String(error)}`,
        { sessionId, path: artifact.target, trashId },
      )
    }
    // The move must have emptied the original location; a source that is
    // still there means the artifact exists twice and the deletion has not
    // happened yet.
    if (await this.pathExists(artifact.target)) {
      try {
        await this.removeWithRetries(artifact.target, sessionId)
      } catch (error) {
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: the artifact of session "${sessionId}" is still at "${artifact.target}" after the move; a copy also sits in the trash`,
        )
        throw error
      }
    }
    this.rememberTrashEntry({
      trashId,
      sessionId,
      deletedAt: manifest.deletedAt,
      originalPath: artifact.target,
      path: entryPath,
      moveState: manifest.moveState,
      children,
      childrenCount,
      header: manifest.header,
      accounting: manifest.accounting,
    })
    return { trashId, path: entryPath }
  },

  /**
   * Create the directory that will hold one trashed artifact.
   *
   * The name carries the session id and a timestamp, so two deletions of the
   * same id cannot collide; should a name still be taken, the next one is
   * used instead of overwriting the entry that is already there.
   * @param root - the trash root.
   * @param sessionId - durable Session identity.
   * @param stamp - the entry's timestamp.
   * @returns the trash id and the entry's path.
   */
  async createTrashEntry(root, sessionId, stamp) {
    for (let attempt = 0; attempt < TRASH_NAME_ATTEMPTS; attempt++) {
      const trashId = trashEntryName(sessionId, stamp.slug, attempt)
      const entryPath = join(root, trashId)
      try {
        // Without `recursive` an existing name is a collision, not a success.
        await mkdir(entryPath)
        return { trashId, path: entryPath }
      } catch (error) {
        if (error?.code !== 'EEXIST' || attempt === TRASH_NAME_ATTEMPTS - 1) throw error
      }
    }
    throw new SessionDeleteError(
      'session-delete/io',
      `sessionDelete: no free trash entry name was left for session "${sessionId}"`,
      { sessionId },
    )
  },

  /**
   * A strictly increasing timestamp for one trash entry.
   *
   * Two deletions in the same millisecond would otherwise share a name and
   * a listing order, so the clock is nudged forward until it advances.
   * @returns the ISO timestamp and its filesystem-safe form.
   */
  nextStamp() {
    const now = Date.now()
    const next = now > this.lastStampAt ? now : this.lastStampAt + 1
    this.lastStampAt = next
    const iso = new Date(next).toISOString()
    return { iso, slug: iso.replace(/[:.]/g, '-') }
  },

  /**
   * Move one artifact to another path, crossing devices if it must.
   *
   * A rename is atomic within one volume. Across volumes it is impossible,
   * so the artifact is copied first and the source dropped afterwards: a
   * failed copy therefore leaves the original exactly as it was.
   * @param source - the absolute path to move.
   * @param destination - the absolute path to move it to.
   */
  async moveArtifact(source, destination, options = {}) {
    try {
      await rename(source, destination)
      return
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error
    }
    // Never copy directly to the visible destination. A crash during cp would
    // otherwise leave a partial artifact that looks like a completed move.
    const staging = `${destination}${COPY_STAGE_SUFFIX}`
    await cp(source, staging, { recursive: true, force: false, errorOnExist: true })
    // Promotion is atomic because staging and destination share the trash
    // volume. Recovery can distinguish a partial stage from a complete copy.
    await rename(staging, destination)
    if (typeof options.afterPromote === 'function') {
      await options.afterPromote(source)
    } else {
      await rm(source, { recursive: true, force: true })
    }
  },

  /**
   * Remove one artifact path.
   *
   * The single filesystem call the deletion makes, kept as its own method so
   * the retry loop above stays testable without provoking real Windows sharing
   * violations.
   * @param target - absolute artifact path (session directory or file).
   * @returns resolution once the artifact is absent.
   */
  removeArtifact(target) {
    return rm(target, { recursive: true, force: true })
  },

  /**
   * Whether a path entry still exists, including a dangling final symlink.
   *
   * Use lstat rather than stat: a broken symlink is still an artifact that
   * must be moved, restored or cleaned up as a link. A non-ENOENT failure
   * counts as present so callers fail closed instead of silently skipping it.
   * @param target - absolute artifact path.
   * @returns whether the path entry exists.
   */
  async pathExists(target) {
    try {
      await lstat(target)
      return true
    } catch (error) {
      return error?.code === 'ENOENT' ? false : true
    }
  }
  }
}
