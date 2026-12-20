/**
 * Host-side cross-process coordination and native Session write leases.
 *
 * This module owns filesystem locks shared by plugin instances and the
 * provider-native write handle lifecycle. It receives the Host error class
 * and store-specific helpers from the caller, preserving the existing error
 * contract and retry policy without introducing a runtime dependency.
 */
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

export function createSessionLockMethods({
  SessionDeleteError,
  readBoundedTransactionFile,
  resolveThroughExistingAncestors,
  delay,
  removeRetryDelay,
  REMOVE_ATTEMPTS,
  PROCESS_LOCK_OWNER_FILE,
  PROCESS_LOCK_OWNER_MAX_BYTES,
  PROCESS_LOCK_RECLAIM_FILE,
  PROCESS_LOCK_WAIT_MS,
  PROCESS_LOCK_POLL_MS,
}) {
  return {
  /**
   * Stable lock directory shared by plugin instances using the same session store.
   * It lives beside (not inside) the store so the store's project scanner cannot
   * mistake lock metadata for a project directory.
   */
  async processLockRoot() {
    const storeRoot = this.storeRoot()
    const anchor = storeRoot ?? (this.configuredTrashRoot !== undefined
      ? resolve(this.configuredTrashRoot)
      : process.cwd())
    let canonicalAnchor
    try {
      // Different Harness processes may reach the same store through a
      // symlinked path. Resolve existing ancestors before deriving the shared
      // lock directory so those aliases converge on one filesystem location.
      canonicalAnchor = await resolveThroughExistingAncestors(anchor)
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/lock-unavailable',
        'sessionDelete: the session-store location could not be canonicalized; no operation was started',
        { path: anchor, causeCode: error?.code },
      )
    }
    const parent = storeRoot !== undefined || this.configuredTrashRoot !== undefined
      ? dirname(canonicalAnchor)
      : canonicalAnchor
    return join(parent, '.session-delete-locks')
  },

  /** A filesystem-safe, fixed-length lock name for an arbitrary session id. */
  async processLockPath(sessionId) {
    const key = createHash('sha256').update(sessionId).digest('hex')
    return join(await this.processLockRoot(), `${key}.lock`)
  },

  /** Whether a PID is still present on this host; uncertain errors fail safe. */
  isProcessAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return true
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error?.code === 'ESRCH' ? false : true
    }
  },

  /** Read and validate lock metadata without treating malformed state as stale. */
  async readProcessLockOwner(lockPath) {
    const lockStat = await lstat(lockPath).catch((error) => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (!lockStat) return undefined
    if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        'sessionDelete: the operation lock path is not a real directory; refusing to follow it',
        { path: lockPath, reason: 'symlinked-lock-directory' },
      )
    }

    const ownerPath = join(lockPath, PROCESS_LOCK_OWNER_FILE)
    const ownerStat = await lstat(ownerPath).catch((error) => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (!ownerStat) return undefined
    if (!ownerStat.isFile() || ownerStat.isSymbolicLink()) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        'sessionDelete: the operation lock owner must be a regular file; refusing to follow it',
        { path: ownerPath, reason: 'symlinked-lock-owner' },
      )
    }

    let owner
    try {
      owner = JSON.parse(await readBoundedTransactionFile(
        ownerPath,
        PROCESS_LOCK_OWNER_MAX_BYTES,
        'process lock owner metadata',
      ))
    } catch {
      return undefined
    }
    if (
      owner === null ||
      typeof owner !== 'object' ||
      !Number.isSafeInteger(owner.pid) ||
      typeof owner.host !== 'string' ||
      typeof owner.token !== 'string' ||
      owner.token.length === 0
    ) return undefined
    return owner
  },

  /**
   * Acquire a cross-process session lock using atomic mkdir.
   *
   * Only a lock whose owner is on this host and whose PID is definitely gone
   * may be reclaimed. Unknown, malformed, foreign-host and permission-denied
   * states are never guessed stale. A crash between mkdir and owner metadata
   * intentionally leaves a fail-closed orphan for manual inspection.
   */
  async acquireProcessLock(sessionId) {
    return this.acquireProcessLockAt(await this.processLockPath(sessionId), sessionId)
  },

  /**
   * Acquire one named cross-process lock using the same fail-closed protocol
   * as session locks. The path is a dedicated namespace, not a session id.
   */
  async acquireProcessLockAt(lockPath, label) {
    const root = dirname(lockPath)
    await mkdir(root, { recursive: true })
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new SessionDeleteError(
        'session-delete/unsafe-path',
        'sessionDelete: the operation lock root is not a real directory; refusing to follow it',
        { path: root, reason: 'symlinked-lock-root' },
      )
    }
    const startedAt = Date.now()

    const claim = async () => {
      await mkdir(lockPath)
      const owner = { pid: process.pid, host: hostname(), token: randomUUID(), createdAt: Date.now() }
      try {
        await writeFile(join(lockPath, PROCESS_LOCK_OWNER_FILE), `${JSON.stringify(owner)}\n`, { flag: 'wx' })
      } catch (error) {
        // Never remove the canonical path blindly here: if ownership changed
        // between mkdir and this failure, recursive removal could erase a
        // different process's newly-claimed lock. An ownerless directory is
        // deliberately fail-closed and can be inspected by an operator.
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: writing lock ownership for "${label}" failed; the lock directory was preserved for inspection: ${String(error)}`,
        )
        throw error
      }
      // Key by the canonical lock path so named locks cannot collide with a
      // session id or with another internal coordination domain.
      this.processLockTokens.set(lockPath, owner.token)
      return async () => {
        const current = await this.readProcessLockOwner(lockPath)
        if (current?.token !== owner.token || current.pid !== process.pid || current.host !== owner.host) {
          this[OWNER_SERVICES].logger?.warn(`sessionDelete: lock ownership changed for "${label}"; the lock was left untouched`)
          return
        }
        try {
          await rm(lockPath, { recursive: true })
        } catch (error) {
          this[OWNER_SERVICES].logger?.warn(`sessionDelete: releasing the lock for "${label}" failed: ${String(error)}`)
        } finally {
          if (this.processLockTokens.get(lockPath) === owner.token) this.processLockTokens.delete(lockPath)
        }
      }
    }

    /**
     * Windows can report EPERM, rather than EEXIST, when another process
     * creates the same directory concurrently. Treat it as contention only
     * after lstat proves the target is already a real directory.
     */
    const isWindowsDirectoryCollision = async (error) => {
      if (process.platform !== 'win32' || error?.code !== 'EPERM') return false
      const current = await lstat(lockPath).catch((statError) => {
        if (statError?.code === 'ENOENT') return undefined
        throw statError
      })
      // The competing process may have completed and removed its lock between
      // our EPERM and this lstat. Treat that narrow race as contention and let
      // the bounded acquisition loop retry; a persistent permission failure
      // still reaches the normal lock timeout without mutating any path.
      if (current === undefined) return true
      if (!current.isDirectory() || current.isSymbolicLink()) {
        throw new SessionDeleteError(
          'session-delete/unsafe-path',
          'sessionDelete: the operation lock path is not a real directory; refusing to follow it',
          { path: lockPath, reason: 'non-directory-lock-path' },
        )
      }
      return true
    }

    while (true) {
      try {
        return await claim()
      } catch (error) {
        if (error?.code !== 'EEXIST' && !(await isWindowsDirectoryCollision(error))) throw error
      }

      const owner = await this.readProcessLockOwner(lockPath)
      if (owner !== undefined && owner.host === hostname() && !this.isProcessAlive(owner.pid)) {
        // Claim a sentinel inside the observed lock directory before renaming
        // it. Delayed observers of the same dead owner cannot rename a live
        // replacement after another process has reclaimed the canonical path.
        const reclaimPath = join(lockPath, PROCESS_LOCK_RECLAIM_FILE)
        const reclaimOwner = {
          pid: process.pid,
          host: hostname(),
          token: randomUUID(),
          createdAt: Date.now(),
        }
        const reclaimContents = JSON.stringify(reclaimOwner) + '\n'
        let reclaimDirectory = lockPath
        let reclaimAcquired = false
        try {
          await writeFile(reclaimPath, reclaimContents, { flag: 'wx', mode: 0o600 })
          reclaimAcquired = true
        } catch (error) {
          if (error?.code !== 'EEXIST' && error?.code !== 'ENOENT') throw error
        }

        if (reclaimAcquired) {
          try {
            const currentOwner = await this.readProcessLockOwner(lockPath)
            if (
              currentOwner?.token === owner.token &&
              currentOwner.pid === owner.pid &&
              currentOwner.host === owner.host &&
              !this.isProcessAlive(currentOwner.pid)
            ) {
              const quarantine = lockPath + '.stale-' + randomUUID()
              await rename(lockPath, quarantine)
              reclaimDirectory = quarantine
              const movedOwner = await this.readProcessLockOwner(quarantine)
              if (
                movedOwner?.token === owner.token &&
                movedOwner.pid === owner.pid &&
                movedOwner.host === owner.host &&
                !this.isProcessAlive(movedOwner.pid)
              ) {
                try {
                  const release = await claim()
                  await rm(quarantine, { recursive: true, force: true }).catch((error) => {
                    this[OWNER_SERVICES].logger?.warn('sessionDelete: removing stale lock quarantine "' + quarantine + '" failed: ' + String(error))
                  })
                  return release
                } catch (error) {
                  if (error?.code !== 'EEXIST') throw error
                }
              } else {
                this[OWNER_SERVICES].logger?.warn('sessionDelete: stale lock metadata changed for "' + label + '"; preserved "' + quarantine + '"')
              }
            }
          } catch (error) {
            if (error?.code !== 'ENOENT' && error?.code !== 'EEXIST') {
              this[OWNER_SERVICES].logger?.warn('sessionDelete: reclaiming a dead lock for "' + label + '" failed: ' + String(error))
            }
          } finally {
            const markerPath = join(reclaimDirectory, PROCESS_LOCK_RECLAIM_FILE)
            const markerContents = await readFile(markerPath, 'utf8').catch(() => undefined)
            if (markerContents === reclaimContents) {
              await rm(markerPath, { force: true }).catch((error) => {
                this[OWNER_SERVICES].logger?.warn('sessionDelete: removing stale-lock reclaim marker "' + markerPath + '" failed: ' + String(error))
              })
            }
          }
        }
      }
      if (Date.now() - startedAt >= PROCESS_LOCK_WAIT_MS) {
        throw new SessionDeleteError(
          'session-delete/lock-timeout',
          `sessionDelete: another process holds the operation lock for "${label}", or its ownership cannot be verified; no filesystem changes were made`,
          { sessionId: label, lockPath, ownerPid: owner?.pid, ownerHost: owner?.host },
        )
      }
      await delay(PROCESS_LOCK_POLL_MS)
    }
  },

  /** Run a session mutation while holding its cross-process filesystem lock. */
  async withProcessLock(sessionId, run) {
    const release = await this.acquireProcessLock(sessionId)
    try {
      return await run()
    } finally {
      await release()
    }
  },

  /** Serialize audit append-and-trim across every process sharing the store. */
  async withAuditLock(run) {
    const lockPath = join(await this.processLockRoot(), 'audit-trail.lock')
    const release = await this.acquireProcessLockAt(lockPath, 'audit trail')
    try {
      return await run()
    } finally {
      await release()
    }
  },

  /**
   * Acquire the Host's native single-writer handle when this persistence
   * provider exposes the handle-based API.
   *
   * Newer Harness builds use this handle to hold the provider's own write
   * lease across the artifact move. A live session is first stopped and
   * detached by runDelete(); its writer may need a short time to close. An
   * unmaterialized live session has no durable artifact and is allowed to
   * return NotFound. Older providers without open() retain the plugin-only
   * coordination path.
   *
   * @param sessionId - durable Session identity.
   * @param options - whether a missing live artifact is acceptable and
   *   whether a closing live writer should be retried.
   * @returns the acquired write handle, or undefined for an old provider /
   *   an unmaterialized live session.
   */
  async acquireHostWriteHandle(sessionId, { allowMissing = false, retryOwned = false } = {}) {
    const persistence = this[OWNER_SERVICES].sessionPersistence
    if (typeof persistence?.open !== 'function') return undefined

    for (let attempt = 0; attempt < (retryOwned ? REMOVE_ATTEMPTS : 1); attempt += 1) {
      try {
        const handle = await persistence.open(sessionId, 'write')
        if (handle?.access !== 'write' || typeof handle.close !== 'function') {
          await Promise.resolve(handle?.close?.()).catch(() => {})
          throw new SessionDeleteError(
            'session-delete/unsupported-store',
            'sessionDelete: the Host returned an invalid write handle; nothing was removed',
            { sessionId, reason: 'invalid-write-handle' },
          )
        }
        return handle
      } catch (error) {
        if (error instanceof SessionDeleteError) throw error
        if (error?.name === 'SessionPersistenceNotFoundError') {
          if (allowMissing) return undefined
          throw new SessionDeleteError(
            'session-delete/not-found',
            `sessionDelete: session "${sessionId}" no longer has a stored artifact; nothing was removed`,
            { sessionId, reason: 'write-open-not-found' },
          )
        }
        if (error?.name === 'SessionAlreadyOwnedError') {
          if (retryOwned && attempt < REMOVE_ATTEMPTS - 1) {
            await delay(removeRetryDelay(attempt))
            continue
          }
          throw new SessionDeleteError(
            'session-delete/locked',
            `sessionDelete: another Harness writer still owns session "${sessionId}"; nothing was removed`,
            { sessionId, reason: 'write-owned', attempts: attempt + 1 },
          )
        }
        throw new SessionDeleteError(
          'session-delete/unreadable',
          `sessionDelete: the Host could not acquire write ownership for session "${sessionId}": ${error instanceof Error ? error.message : String(error)}`,
          { sessionId, reason: 'write-open-failed', causeName: error?.name },
        )
      }
    }
    throw new SessionDeleteError(
      'session-delete/locked',
      `sessionDelete: another Harness writer still owns session "${sessionId}"; nothing was removed`,
      { sessionId, reason: 'write-owned', attempts: REMOVE_ATTEMPTS },
    )
  },

  /** Release a Host-native write handle after the artifact has left its store path. */
  async releaseHostWriteHandle(handle, sessionId) {
    if (handle === undefined) return
    try {
      await handle.close()
    } catch (error) {
      // The artifact is already detached from the store path. A close failure
      // is logged, not allowed to turn a committed deletion into a false
      // "nothing changed" result.
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: closing the Host write handle for "${sessionId}" failed: ${String(error)}`,
      )
    }
  }

  }
}
