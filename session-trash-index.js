/**
 * Host Trash index and manifest projection methods.
 *
 * This module owns the bounded on-disk listing and the in-memory index of
 * recoverable entries. Transaction execution, recovery policy and filesystem
 * safety remain on the Host service and are supplied through its methods and
 * injected primitive helpers.
 */
import { lstat, opendir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  readBoundedTransactionFile,
  sameFileIdentity,
  matchesTrashMoveSnapshot,
  assertSafeTrashEntryDirectory,
  resolveThroughExistingAncestors,
  samePath,
  isInside,
} from './session-filesystem.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createTrashIndexMethods({
  SessionDeleteError,
  compareTrashEntries,
  TRASH_SCAN_MAX_BYTES,
  SWEEP_ENTRY_LIMIT,
  TRASH_MARKER_MAX_BYTES,
  MANIFEST_FILE_NAME,
  TRASH_MANIFEST_MAX_BYTES,
  ARTIFACT_DIR_NAME,
  COPY_STAGE_SUFFIX,
  COPYING_MARKER_FILE_NAME,
  TRASH_MOVE_PREPARING,
}) {
  return {
  /**
   * The trashed conversations, newest first.
   *
   * The listing is read from the disk, so it also reports entries another
   * process left behind, and it is the moment the retention sweep runs.
   * @returns the trash entries.
   */
  async listTrash() {
    await this.sweepTrash()
    const entries = await this.refreshTrash()
    return {
      // Keep the RPC projection deliberately path-free. The browser needs
      // only the display title, identity, time and recovery state; originalPath
      // remains Host-private transaction metadata and never crosses the Gateway.
      entries: entries.map((entry) => ({
        trashId: entry.trashId,
        sessionId: entry.sessionId,
        ...(typeof entry.displayTitle === 'string' && entry.displayTitle.length > 0
          ? { displayTitle: entry.displayTitle }
          : {}),
        deletedAt: entry.deletedAt,
        // Present only for an entry whose files are already restored but whose
        // workspace accounting still has to be replayed; such an entry holds no
        // artifact and a restore (or a launch) finishes it.
        ...(entry.restoreState === undefined ? {} : { restoreState: entry.restoreState }),
      })),
    }
  },

  /**
   * The newest trash entry of one session, when it has one.
   *
   * The index is read from the disk the first time it is needed, so a
   * conversation trashed by an earlier run is still found.
   * @param sessionId - durable Session identity.
   * @returns the trash entry, or undefined when the session is not trashed.
   */
  async trashEntryFor(sessionId) {
    if (!this.trashLoaded) await this.refreshTrash()
    return this.trashBySession.get(sessionId)
  },

  /**
   * Recover a trash move interrupted after its transaction marker was written.
   *
   * The copy is first built at a private staging path and atomically renamed
   * into place. A visible artifact therefore means the copy completed. Before
   * deleting a surviving source, compare its identity with the snapshot stored
   * in the marker; if another writer replaced it, preserve both paths.
   * @param path - the trash entry directory.
   * @param manifest - the entry manifest.
   * @returns whether the entry is safe to expose in the trash index.
   */
  async recoverTrashMove(path, manifest) {
    const markerPath = join(path, COPYING_MARKER_FILE_NAME)
    if (!(await this.pathExists(markerPath))) return true

    let identity
    try {
      identity = JSON.parse(await readBoundedTransactionFile(markerPath, TRASH_MARKER_MAX_BYTES, 'trash move marker'))
    } catch {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: the recovery marker in "${path}" is unreadable; both copies were preserved`)
      return false
    }

    const sourcePath = manifest.originalPath
    const artifact = join(path, ARTIFACT_DIR_NAME)
    const staging = `${artifact}${COPY_STAGE_SUFFIX}`
    const artifactExists = await this.pathExists(artifact)
    if (typeof sourcePath !== 'string' || sourcePath.length === 0) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: the interrupted move in "${path}" has no verifiable source path; both copies were preserved`)
      return false
    }

    const root = this.storeRoot()
    if (root === undefined) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: cannot recover "${path}" without a verifiable session-store root`)
      return false
    }

    // Resolve the source's parent, not the final component. This keeps a
    // replaced project-directory symlink from redirecting the later rename,
    // while preserving a final-component symlink as the artifact itself.
    let source
    let sourceStat
    try {
      const canonicalRoot = await realpath(root)
      const canonicalParent = await resolveThroughExistingAncestors(dirname(sourcePath))
      const name = basename(sourcePath)
      if (
        !name ||
        !isInside(canonicalRoot, canonicalParent) ||
        samePath(canonicalParent, canonicalRoot)
      ) {
        this[OWNER_SERVICES].logger?.warn(`sessionDelete: the source of interrupted move "${path}" is outside its session store; both copies were preserved`)
        return false
      }
      source = join(canonicalParent, name)
      sourceStat = await lstat(source).catch((error) => {
        if (error?.code === 'ENOENT') return undefined
        throw error
      })
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: cannot verify the source of interrupted move "${path}": ${String(error)}`)
      return false
    }

    const sourceExists = sourceStat !== undefined
    if (!artifactExists) {
      if (sourceExists) {
        // The copy was never atomically promoted. The source is untouched and
        // remains authoritative, so discard only the incomplete trash entry.
        await this.discardTrashEntry(path)
        return false
      }
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: the interrupted move in "${path}" has no surviving source or artifact`)
      return false
    }

    if (
      sourceExists &&
      (!matchesTrashMoveSnapshot(identity, sourceStat) || !(await this.artifactsMatch(source, artifact)))
    ) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: the source of interrupted move "${path}" changed; both copies were preserved for manual recovery`,
      )
      return false
    }

    // Once the complete copy is visible, move the original to a deterministic
    // tombstone on its own volume before recursively removing it. A crash
    // during rm then cannot leave a partial directory at the live session path.
    const tombstone = join(dirname(source), `.session-delete-${basename(path)}.moving`)
    let tombstoneStat = await lstat(tombstone).catch((error) => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (sourceExists && tombstoneStat !== undefined) {
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: both source and tombstone exist for interrupted move "${path}"`)
      return false
    }
    if (!sourceExists && tombstoneStat !== undefined && !matchesTrashMoveSnapshot(identity, tombstoneStat)) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: the tombstone of interrupted move "${path}" no longer matches its recorded source; it was preserved`,
      )
      return false
    }

    if (sourceExists) {
      try {
        await rename(source, tombstone)
      } catch (error) {
        // Another recovery pass may already have completed the atomic rename
        // and removed the tombstone. Treat ENOENT as complete only after
        // confirming the source is absent; other failures remain actionable.
        if (error?.code !== 'ENOENT' || (await this.pathExists(source))) throw error
      }
      tombstoneStat = await lstat(tombstone).catch((error) => {
        if (error?.code === 'ENOENT') return undefined
        throw error
      })
    }
    if (tombstoneStat !== undefined) {
      if (!matchesTrashMoveSnapshot(identity, tombstoneStat)) {
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: the tombstone of interrupted move "${path}" changed before removal; it was preserved`,
        )
        return false
      }
      await this.removeWithRetries(tombstone, manifest.sessionId)
    }

    await rm(markerPath, { force: true })
    await rm(staging, { recursive: true, force: true })
    return true
  },
  /**
   * Read every trash entry from the disk.
   *
   * The listing is bounded so a huge trash cannot stall one request, and an
   * entry without a readable manifest is skipped rather than guessed at.
   * @returns the trash entries, newest first.
   */
  async readTrashEntries({ recoverMoves = true } = {}) {
    let root
    try {
      root = await this.resolveTrashRoot()
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: refusing to read an unsafe Trash location: ${String(error)}`,
      )
      return []
    }
    if (root === undefined) return []
    const candidates = []
    try {
      const directory = await opendir(root)
      // Bound raw entries, not only valid Trash directories. A root full of
      // junk files must not force a complete, unbounded directory scan.
      for await (const item of directory) {
        if (candidates.length >= SWEEP_ENTRY_LIMIT) break
        candidates.push(item)
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      this[OWNER_SERVICES].logger?.warn(`sessionDelete: reading the trash directory failed: ${String(error)}`)
      return []
    }
    const entries = []
    let manifestBytes = 0
    for (const item of candidates) {
      if (!item.isDirectory()) continue
      const path = join(root, item.name)
      const manifestPath = join(path, MANIFEST_FILE_NAME)
      let manifestStat
      try {
        manifestStat = await lstat(manifestPath)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          this[OWNER_SERVICES].logger?.warn(
            `sessionDelete: inspecting the manifest for "${item.name}" failed: ${String(error)}`,
          )
        }
        continue
      }
      // A symlink or non-file manifest is rejected by readManifest below and
      // never followed. Count only regular files toward the scan's byte budget.
      const regularManifest = manifestStat.isFile() && !manifestStat.isSymbolicLink()
      if (regularManifest && manifestStat.size > TRASH_SCAN_MAX_BYTES - manifestBytes) {
        throw new SessionDeleteError(
          'session-delete/trash-unavailable',
          'sessionDelete: Trash metadata exceeds the safe aggregate scan budget; the listing was aborted rather than returning an incomplete inventory',
          { reason: 'trash-scan-byte-limit', limit: TRASH_SCAN_MAX_BYTES },
        )
      }
      const manifest = await this.readManifest(path)
      if (regularManifest) {
        // readManifest independently verifies the opened file's identity.
        // Recheck the path snapshot as well, so a replacement between this
        // budget check and the read cannot bypass the aggregate accounting.
        const after = await lstat(manifestPath).catch((error) => {
          if (error?.code === 'ENOENT') return undefined
          throw error
        })
        if (
          !after ||
          !after.isFile() ||
          after.isSymbolicLink() ||
          !sameFileIdentity(manifestStat, after) ||
          manifestStat.size !== after.size ||
          manifestStat.mtimeMs !== after.mtimeMs ||
          manifestStat.ctimeMs !== after.ctimeMs
        ) {
          throw new SessionDeleteError(
            'session-delete/trash-unavailable',
            'sessionDelete: a Trash manifest changed during the bounded scan; the listing was aborted',
            { reason: 'trash-manifest-changed' },
          )
        }
        manifestBytes += manifestStat.size
      }
      if (manifest === undefined) continue
      if (recoverMoves && manifest.moveState === TRASH_MOVE_PREPARING) {
        const sessionId = typeof manifest.sessionId === 'string' ? manifest.sessionId : ''
        if (sessionId.length === 0) continue
        const settled = await this.runTrashOperation(
          'move-preparation-recovery',
          sessionId,
          async () => {
            const current = await this.readManifest(path)
            if (current === undefined) return !(await this.pathExists(path))
            if (current.moveState !== TRASH_MOVE_PREPARING) return true
            const [artifactExists, sourceExists] = await Promise.all([
              this.pathExists(join(path, ARTIFACT_DIR_NAME)),
              this.pathExists(current.originalPath),
            ])
            return artifactExists && !sourceExists
          },
        )
        if (!settled) continue
        const current = await this.readManifest(path)
        if (current === undefined) continue
        Object.assign(manifest, current)
      }
      if (recoverMoves && (await this.pathExists(join(path, COPYING_MARKER_FILE_NAME)))) {
        const sessionId = typeof manifest.sessionId === 'string' ? manifest.sessionId : ''
        if (sessionId.length === 0) continue
        const recovered = await this.runTrashOperation(
          'move-recovery',
          sessionId,
          async () => {
            const currentManifest = await this.readManifest(path)
            return currentManifest === undefined ? false : this.recoverTrashMove(path, currentManifest)
          },
        )
        if (!recovered) continue
      }
      entries.push({
        trashId: item.name,
        sessionId: typeof manifest.sessionId === 'string' ? manifest.sessionId : '',
        ...(typeof manifest.displayTitle === 'string' && manifest.displayTitle.length > 0
          ? { displayTitle: manifest.displayTitle.slice(0, 512) }
          : {}),
        deletedAt: typeof manifest.deletedAt === 'string' ? manifest.deletedAt : '',
        originalPath: typeof manifest.originalPath === 'string' ? manifest.originalPath : '',
        ...(typeof manifest.moveState === 'string' ? { moveState: manifest.moveState } : {}),
        path,
        children: Array.isArray(manifest.children) ? manifest.children : [],
        childrenCount:
          typeof manifest.childrenCount === 'number' ? manifest.childrenCount : (manifest.children ?? []).length,
        // The header and the accounting record are what a restore needs; they
        // travel with the manifest so the trash entry alone is enough.
        header: manifest.header !== null && typeof manifest.header === 'object' ? manifest.header : undefined,
        accounting:
          manifest.accounting !== null && typeof manifest.accounting === 'object'
            ? manifest.accounting
            : undefined,
        restoreState: typeof manifest.restoreState === 'string' ? manifest.restoreState : undefined,
        restoreIdentity:
          manifest.restoreIdentity !== null && typeof manifest.restoreIdentity === 'object' &&
          !Array.isArray(manifest.restoreIdentity) ? manifest.restoreIdentity : undefined,
      })
    }
    entries.sort(compareTrashEntries)
    return entries
  },

  /**
   * Read the manifest of one trash entry.
   * @param path - the trash entry directory.
   * @returns the manifest, or undefined when it is missing or unreadable.
   */
  async readManifest(path) {
    try {
      const root = await this.resolveTrashRoot()
      if (root === undefined) return undefined
      await assertSafeTrashEntryDirectory(root, path)
      const text = await readBoundedTransactionFile(
        join(path, MANIFEST_FILE_NAME),
        TRASH_MANIFEST_MAX_BYTES,
        'trash manifest',
      )
      const manifest = JSON.parse(text)
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return undefined
      return manifest
    } catch {
      return undefined
    }
  },

  /**
   * Replace the in-memory trash index.
   *
   * A refresh that overlapped a mutation merges instead of replacing: the
   * mutation's entry may not have been on the disk when the refresh read it.
   * @param entries - the entries read from the disk.
   * @param merge - whether the entries known already are kept.
   */
  setTrashIndex(entries, merge = false) {
    const index = merge ? new Map(this.trashIndex) : new Map()
    const bySession = merge ? new Map(this.trashBySession) : new Map()
    for (const entry of entries) {
      index.set(entry.trashId, entry)
      // The listing is newest first, so the first entry of a session wins.
      if (!bySession.has(entry.sessionId)) bySession.set(entry.sessionId, entry)
    }
    this.trashIndex = index
    this.trashBySession = bySession
    this.trashLoaded = true
  },

  /**
   * Record one trash entry in the in-memory index.
   * @param entry - the entry that now exists on the disk.
   */
  rememberTrashEntry(entry) {
    this.trashIndex.set(entry.trashId, entry)
    this.trashBySession.set(entry.sessionId, entry)
    this.trashLoaded = true
    this.trashRevision += 1
  },

  /**
   * Drop one trash entry from the in-memory index.
   * @param trashId - the entry's trash id.
   */
  forgetTrashEntry(trashId) {
    const entry = this.trashIndex.get(trashId)
    this.trashIndex.delete(trashId)
    if (entry !== undefined && this.trashBySession.get(entry.sessionId)?.trashId === trashId) {
      this.trashBySession.delete(entry.sessionId)
    }
    this.trashLoaded = true
    this.trashRevision += 1
  },

  /**
   * Read the trash index from the disk.
   *
   * The service does this once when it starts, so the first request already
   * knows what an earlier run left in the trash.
   * @returns the trash entries, newest first.
   */
  async refreshTrash({ recoverMoves = true, force = false } = {}) {
    if (!force && this.trashRefreshPromise !== undefined) return this.trashRefreshPromise
    const revision = this.trashRevision
    const task = this.readTrashEntries({ recoverMoves }).then((entries) => {
      // A mutation that landed while the disk was read would be lost by a
      // plain replacement, so the fresh entries are merged into the index.
      this.setTrashIndex(entries, revision !== this.trashRevision)
      return entries
    }).finally(() => {
      if (this.trashRefreshPromise === task) this.trashRefreshPromise = undefined
    })
    if (!force) this.trashRefreshPromise = task
    return task
  },
  }
}
