/**
 * Session artifact locator and storage trust-boundary methods.
 *
 * This module proves that provider-supplied Session paths belong to the
 * configured store, resolves existing ancestors without following a
 * replaceable alias, and validates the Trash root outside that store.
 * It performs no artifact moves or removals.
 */
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  prepareSafeTrashRoot,
  validateTrashRootOutsideStore,
  samePath,
  isInside,
  resolveThroughExistingAncestors,
} from './session-filesystem.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createSessionArtifactLocatorMethods({
  SessionDeleteError,
  REMOVABLE_KINDS,
  TRASH_DIR_NAME,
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
  }
}
