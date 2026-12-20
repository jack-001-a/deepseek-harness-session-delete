/**
 * Host half of the session-delete bundle.
 *
 * Owns one operation: delete a stored conversation. The session's durable
 * log artifact leaves its location — into a recoverable trash by default, or
 * off the disk entirely in permanent mode — and its workspace accounting
 * (membership, pin, archive) is released. Recoverable Trash retains its list
 * projection (including the title); only irreversible deletion removes that
 * metadata before the browser is told the row is gone.
 *
 * The browser half calls `sessionDelete/delete` over the shared Remote
 * carrier. The endpoint is reachable through the API Gateway's runtime "SRC"
 * dispatch: the Gateway looks for a live Service that carries a
 * `typertRemote` binding plus Remote method markers, so this bundle needs no
 * generated Typert artifact. The same descriptor also exports `describe`,
 * `restore`, `purge` and `listTrash`, so the browser can offer the reversible
 * flow and undo it without a second plugin.
 *
 * Ordering is transactional on purpose: every step before the artifact
 * removal can still be abandoned without leaving a user-visible
 * inconsistency, so the one irreversible step runs first among the mutating
 * steps and everything after it is fail-soft. A failed deletion therefore
 * leaves the conversation exactly as it was, and retrying is meaningful.
 *
 * The bundle deliberately has no package dependencies: a bundle installed from
 * a local directory resolves its imports from that directory, so every import
 * would have to be a Node built-in.
 */
import { Buffer } from 'node:buffer'
import { constants as fsConstants } from 'node:fs'
import { appendFile, cp, lstat, mkdir, open, opendir, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  executeAttachmentCleanup,
  installFileUploadTracking,
  installFileSystemTracking,
  executeWorkspaceFileCleanup,
  prepareAttachmentCleanup,
  releaseAttachmentCleanupPlan,
} from './attachment-cleanup.js'
import { resolveCordisRootContext, resolveCordisService, resolveSessionControllerAgentRegistry, resolveSessionControllerAgentRegistryFromAgentController } from './session-controller-agent-registry.js'

/** Cordis service key of this plugin's service. */
const SERVICE_KEY = 'sessionDelete'
/** Wire namespace the API Gateway exposes for this service. */
const NAMESPACE = 'sessionDelete'
/** Property the Typert protocol stores Remote method markers under. */
const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods'
/** Shared symbol Cordis uses to bind a service value to its owning context. */
const TRACKER = Symbol.for('cordis.tracker')
/** Captured owner-scope dependencies; Symbol keys bypass Cordis service re-tracing. */
const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')
/** Captured public AgentHandle owners; private registry removal is not Agent teardown. */
const AGENT_HANDLE_TRACKER = Symbol.for('ybbmm.dsh-session-delete.agent-handle-tracker')
/** Hook installed on DSH 0.3 SessionController's async-initialized Agent controller slot. */
const SESSION_CONTROLLER_AGENT_CONTROLLER_HOOK = Symbol.for('ybbmm.dsh-session-delete.session-controller-agent-controller-hook')
/** Bounded retries for a removal a closing writer may still be holding open. */
const REMOVE_ATTEMPTS = 8
/** First back-off delay; doubled per attempt up to the ceiling. */
const REMOVE_RETRY_BASE_MS = 40
/** Ceiling of the removal back-off delay. */
const REMOVE_RETRY_MAX_MS = 400
/** How many times the projection-cache row is re-checked after a delete. */
const CACHE_ATTEMPTS = 4
/** Pause between projection-cache checks. */
const CACHE_RETRY_MS = 60
/** Errors that mean "a handle is still open", not "this will never work". */
const RETRYABLE_REMOVE_CODES = new Set([
  'EBUSY',
  'EPERM',
  'EACCES',
  'ENOTEMPTY',
  'EEXIST',
  'EMFILE',
  'ENFILE',
])

/**
 * Artifact kinds this build knows how to remove.
 *
 * `dir` and `file` are the store naming its artifact outright. `jsonl` is
 * the shipped JSONL backend: it names the log file inside a per-session
 * directory, and the artifact that may be removed is that directory — it also
 * holds the write-lease lock file. Any other kind is a store this build does
 * not understand, and an unknown kind must never be widened into a
 * directory removal.
 */
const REMOVABLE_KINDS = new Set(['dir', 'file', 'jsonl'])
/** Default number of days a trashed artifact is kept before it is purged. */
const DEFAULT_RETENTION_DAYS = 7
/** Longest supported Trash retention window (ten years). */
const MAX_RETENTION_DAYS = 3650
/** Name of the trash directory the plugin creates beside the session store. */
const TRASH_DIR_NAME = '.trash'
/** Name of the audit trail file inside the trash root. */
const AUDIT_FILE_NAME = 'audit.jsonl'
/** Name of the manifest written beside every trashed artifact. */
const MANIFEST_FILE_NAME = 'meta.json'
const TRASH_MANIFEST_MAX_BYTES = 256 * 1024
/** Aggregate manifest budget for one bounded Trash directory scan. */
const TRASH_SCAN_MAX_BYTES = 16 * 1024 * 1024
const TRASH_MARKER_MAX_BYTES = 16 * 1024
/** Name of the subdirectory that holds the moved artifact in a trash entry. */
const ARTIFACT_DIR_NAME = 'artifact'
/** Marker for a trash move that may need crash recovery. */
const COPYING_MARKER_FILE_NAME = '.copying'
/** Manifest state before the durable Trash move starts. */
const TRASH_MOVE_PREPARING = 'preparing'
/** Manifest state after the durable Trash move starts. */
const TRASH_MOVE_IN_PROGRESS = 'moving'
/** Marker for a restore move that may need crash recovery. */
const RESTORING_MARKER_FILE_NAME = '.restoring'
/** Suffix for an incomplete cross-device copy, never exposed as the artifact. */
const COPY_STAGE_SUFFIX = '.partial'
/** Most child ids one deletion reports; the true count is reported apart. */
const CHILD_LIMIT = 100
/** Most trash entries one sweep examines, so a sweep stays bounded. */
const SWEEP_ENTRY_LIMIT = 500
/** Most trash entries one sweep purges, so a sweep stays bounded. */
const SWEEP_PURGE_LIMIT = 50
/** Most startup recovery operations, so plugin readiness stays bounded. */
const STARTUP_RECOVERY_LIMIT = 50
/** Maximum time an operation waits for another process to release a session lock. */
const PROCESS_LOCK_WAIT_MS = 15000
/** Poll interval while another process owns a session lock. */
const PROCESS_LOCK_POLL_MS = 50
/** Lock owner metadata stored inside each atomically-created lock directory. */
const PROCESS_LOCK_OWNER_FILE = '.owner.json'
const PROCESS_LOCK_OWNER_MAX_BYTES = 4 * 1024
/** Exclusive sentinel that serializes stale-lock reclamation attempts. */
const PROCESS_LOCK_RECLAIM_FILE = '.reclaim'
/** POSIX JSONL write-lease inode; keep it stable while a write handle is held. */
const HOST_WRITE_LOCK_FILE_NAME = 'session.lock'
/** Most audit records the trail file keeps before it is trimmed. */
const AUDIT_MAX_RECORDS = 1000
const AUDIT_MAX_BYTES = 1024 * 1024
const AUDIT_MAX_RECORD_BYTES = 8 * 1024
/** Minimum gap between two retention sweeps. */
const SWEEP_INTERVAL_MS = 5 * 60 * 1000
/** Most characters of a session id kept in a trash entry name. */
const TRASH_NAME_LIMIT = 100
/** How many names one trash entry may try before it gives up. */
const TRASH_NAME_ATTEMPTS = 5
/**
 * Manifest marker of an entry whose artifact is back in the session store but
 * whose workspace accounting could not be restored yet.
 *
 * The entry is kept so a later restore call can finish the accounting without
 * moving the artifact a second time; it holds no artifact of its own by then.
 */
const RESTORE_PENDING = 'accounting-pending'

/**
 * Read a small transaction file without following links or trusting its size.
 */
async function readBoundedTransactionFile(file, maxBytes, label) {
  let handle
  try {
    const before = await lstat(file)
    if (!before.isFile() || before.isSymbolicLink() || (Number.isFinite(before.nlink) && before.nlink > 1)) {
      throw new Error('Refusing to read a non-regular or linked ' + label + '.')
    }
    handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const opened = await handle.stat()
    if (
      !opened.isFile() ||
      (Number.isFinite(opened.nlink) && opened.nlink > 1) ||
      opened.dev !== before.dev || opened.ino !== before.ino ||
      opened.size !== before.size || opened.mtimeMs !== before.mtimeMs || opened.ctimeMs !== before.ctimeMs
    ) throw new Error('The ' + label + ' changed while it was being opened.')
    if (opened.size > maxBytes) throw new Error('The ' + label + ' exceeds its ' + maxBytes + '-byte limit.')

    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1))
    const chunks = []
    let total = 0
    for (;;) {
      const remaining = maxBytes + 1 - total
      if (remaining <= 0) throw new Error('The ' + label + ' grew beyond its byte limit.')
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), total)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) throw new Error('The ' + label + ' grew beyond its byte limit.')
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
    }
    const after = await handle.stat()
    const current = await lstat(file)
    if (
      total !== opened.size || after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      !current.isFile() || current.isSymbolicLink() ||
      (Number.isFinite(current.nlink) && current.nlink > 1) ||
      current.dev !== opened.dev || current.ino !== opened.ino
    ) throw new Error('The ' + label + ' changed while it was being read.')
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total))
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Maximum number of artifact tree entries examined by one recovery comparison. */
const ARTIFACT_COMPARE_MAX_ENTRIES = 10_000
const ARTIFACT_DELETE_ENTRY_LIMIT = 10_000
/** Maximum nesting depth accepted during an artifact tree comparison. */
const ARTIFACT_COMPARE_MAX_DEPTH = 128
/** Fixed-size read buffer used while comparing artifact file contents. */
const ARTIFACT_COMPARE_CHUNK_BYTES = 64 * 1024

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function unchangedFileSnapshot(left, right) {
  return (
    sameFileIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}

async function readChunk(handle, buffer, length, position) {
  let total = 0
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, position + total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  return total
}

/** Compare regular files using fixed-size buffers and stable descriptor snapshots. */
async function regularArtifactFilesMatch(left, right, leftBefore, rightBefore) {
  if (leftBefore.size !== rightBefore.size) return false
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  let leftHandle
  let rightHandle
  try {
    leftHandle = await open(left, flags)
    rightHandle = await open(right, flags)
    const [leftOpened, rightOpened] = await Promise.all([leftHandle.stat(), rightHandle.stat()])
    if (
      !leftOpened.isFile() ||
      !rightOpened.isFile() ||
      !unchangedFileSnapshot(leftBefore, leftOpened) ||
      !unchangedFileSnapshot(rightBefore, rightOpened)
    ) {
      throw new Error('An artifact file changed while it was being opened.')
    }

    const leftBuffer = Buffer.allocUnsafe(ARTIFACT_COMPARE_CHUNK_BYTES)
    const rightBuffer = Buffer.allocUnsafe(ARTIFACT_COMPARE_CHUNK_BYTES)
    let position = 0
    while (position < leftOpened.size) {
      const length = Math.min(ARTIFACT_COMPARE_CHUNK_BYTES, leftOpened.size - position)
      const [leftBytes, rightBytes] = await Promise.all([
        readChunk(leftHandle, leftBuffer, length, position),
        readChunk(rightHandle, rightBuffer, length, position),
      ])
      if (leftBytes !== length || rightBytes !== length) {
        throw new Error('An artifact file was truncated while it was being compared.')
      }
      if (!leftBuffer.subarray(0, length).equals(rightBuffer.subarray(0, length))) return false
      position += length
    }

    const [leftAfter, rightAfter, leftCurrent, rightCurrent] = await Promise.all([
      leftHandle.stat(),
      rightHandle.stat(),
      lstat(left),
      lstat(right),
    ])
    if (
      !unchangedFileSnapshot(leftOpened, leftAfter) ||
      !unchangedFileSnapshot(rightOpened, rightAfter) ||
      !leftCurrent.isFile() ||
      leftCurrent.isSymbolicLink() ||
      !rightCurrent.isFile() ||
      rightCurrent.isSymbolicLink() ||
      !sameFileIdentity(leftOpened, leftCurrent) ||
      !sameFileIdentity(rightOpened, rightCurrent) ||
      leftCurrent.size !== leftOpened.size ||
      rightCurrent.size !== rightOpened.size
    ) {
      throw new Error('An artifact file changed while it was being compared.')
    }
    return true
  } finally {
    await Promise.all([
      leftHandle?.close().catch(() => {}),
      rightHandle?.close().catch(() => {}),
    ])
  }
}

/**
 * Compare two artifact trees without following links or materializing directory
 * listings. A shared entry budget bounds recovery work for wide trees.
 */
async function compareArtifactTrees(left, right, budget, depth = 0) {
  if (depth > ARTIFACT_COMPARE_MAX_DEPTH) {
    throw new Error('Artifact tree exceeds the comparison depth limit.')
  }
  const [leftStat, rightStat] = await Promise.all([
    lstat(left).catch((error) => error?.code === 'ENOENT' ? undefined : Promise.reject(error)),
    lstat(right).catch((error) => error?.code === 'ENOENT' ? undefined : Promise.reject(error)),
  ])
  if (!leftStat || !rightStat) return false
  if (leftStat.isDirectory() !== rightStat.isDirectory()) return false
  if (leftStat.isFile() !== rightStat.isFile()) return false
  if (leftStat.isSymbolicLink() !== rightStat.isSymbolicLink()) return false

  if (leftStat.isFile()) return regularArtifactFilesMatch(left, right, leftStat, rightStat)
  if (leftStat.isSymbolicLink()) {
    const [leftLink, rightLink] = await Promise.all([readlink(left), readlink(right)])
    return leftLink === rightLink
  }
  if (!leftStat.isDirectory()) return false

  let leftCount = 0
  const leftDirectory = await opendir(left)
  for await (const entry of leftDirectory) {
    budget.entries += 1
    leftCount += 1
    if (budget.entries > ARTIFACT_COMPARE_MAX_ENTRIES) {
      throw new Error('Artifact tree exceeds the comparison entry limit.')
    }
    if (!await compareArtifactTrees(join(left, entry.name), join(right, entry.name), budget, depth + 1)) {
      return false
    }
  }

  let rightCount = 0
  const rightDirectory = await opendir(right)
  for await (const _entry of rightDirectory) {
    rightCount += 1
    if (rightCount > leftCount) return false
  }
  if (leftCount !== rightCount) return false

  const [leftAfter, rightAfter] = await Promise.all([lstat(left), lstat(right)])
  if (
    !sameFileIdentity(leftStat, leftAfter) ||
    !sameFileIdentity(rightStat, rightAfter) ||
    leftStat.mtimeMs !== leftAfter.mtimeMs ||
    leftStat.ctimeMs !== leftAfter.ctimeMs ||
    rightStat.mtimeMs !== rightAfter.mtimeMs ||
    rightStat.ctimeMs !== rightAfter.ctimeMs
  ) {
    throw new Error('An artifact directory changed while it was being compared.')
  }
  return true
}


/** Capture the filesystem identity used to recognize a promoted restore target. */
function snapshotArtifactIdentity(stats) {
  const kind = stats.isDirectory() ? 'directory'
    : stats.isFile() ? 'file'
      : stats.isSymbolicLink() ? 'symlink'
        : 'other'
  return { dev: stats.dev, ino: stats.ino, kind }
}

/** Whether a path still names the same filesystem object recorded by a restore transaction. */
function matchesArtifactIdentity(identity, current) {
  if (
    identity === null ||
    typeof identity !== 'object' ||
    Array.isArray(identity) ||
    !Number.isFinite(identity.dev) ||
    !Number.isFinite(identity.ino) ||
    !['directory', 'file', 'symlink', 'other'].includes(identity.kind)
  ) return false
  return identity.dev === current.dev &&
    identity.ino === current.ino &&
    identity.kind === (current.isDirectory() ? 'directory'
      : current.isFile() ? 'file'
        : current.isSymbolicLink() ? 'symlink'
          : 'other')
}

/** Match a recovery source or tombstone to the inode recorded before the copy. */
function matchesTrashMoveSnapshot(identity, current) {
  return (
    identity !== null &&
    typeof identity === 'object' &&
    !Array.isArray(identity) &&
    Number.isFinite(identity.dev) &&
    Number.isFinite(identity.ino) &&
    typeof identity.isDirectory === 'boolean' &&
    Number.isFinite(identity.size) &&
    Number.isFinite(identity.mtimeMs) &&
    identity.dev === current.dev &&
    identity.ino === current.ino &&
    identity.isDirectory === current.isDirectory() &&
    identity.size === current.size &&
    identity.mtimeMs === current.mtimeMs
  )
}

/** Verify that a Trash entry is a real direct child of its configured root. */
async function assertSafeTrashEntryDirectory(root, entry) {
  const [rootStat, entryStat] = await Promise.all([lstat(root), lstat(entry)])
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() ||
      !entryStat.isDirectory() || entryStat.isSymbolicLink()) {
    throw new Error('Refusing to use a non-directory or linked trash path.')
  }
  const [canonicalRoot, canonicalEntry] = await Promise.all([realpath(root), realpath(entry)])
  const child = relative(canonicalRoot, canonicalEntry)
  if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child) || child.includes(sep)) {
    throw new Error('Refusing a trash entry outside its configured trash root.')
  }
}

/**
 * Create or validate the Trash root without following a final symlink.
 * Resolve its parent first so later operations do not traverse a replaceable
 * alias in the configured path.
 */
async function prepareSafeTrashRoot(root) {
  const absolute = resolve(root)
  const name = basename(absolute)
  if (!name) throw new Error('Refusing to use a filesystem root as the Trash directory.')
  const requestedParent = dirname(absolute)
  await mkdir(requestedParent, { recursive: true })
  const canonicalParent = await realpath(requestedParent)
  const canonicalRoot = join(canonicalParent, name)
  try {
    // A non-recursive mkdir treats an existing symlink as a collision rather
    // than succeeding by traversing it.
    await mkdir(canonicalRoot)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  const rootStat = await lstat(canonicalRoot)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Refusing to use a non-directory or symbolic-link Trash root.')
  }
  const [verifiedParent, verifiedRoot] = await Promise.all([
    realpath(canonicalParent),
    realpath(canonicalRoot),
  ])
  const expectedRoot = join(verifiedParent, name)
  if (!samePath(verifiedRoot, expectedRoot)) {
    throw new Error('The Trash root changed while it was being verified.')
  }
  return expectedRoot
}

/**
 * Resolve a Trash root through existing filesystem aliases and prove that it
 * is outside the canonical Session Store. A custom path inside the store
 * would be scanned as a live project; a symlink must not bypass that rule.
 */
async function validateTrashRootOutsideStore(root, storeRoot) {
  const absoluteRoot = resolve(root)
  const rootStat = await lstat(absoluteRoot).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) {
    throw new Error('Refusing to use a non-directory or symbolic-link Trash root.')
  }

  const [canonicalStoreRoot, canonicalTrashRoot] = await Promise.all([
    resolveThroughExistingAncestors(storeRoot),
    resolveThroughExistingAncestors(absoluteRoot),
  ])
  if (
    samePath(canonicalTrashRoot, canonicalStoreRoot) ||
    isInside(canonicalStoreRoot, canonicalTrashRoot)
  ) {
    throw new Error('The Trash root must be outside the Session Store.')
  }
  return canonicalTrashRoot
}

/** Atomically replace one bounded metadata file without following its path. */
async function writeAtomicTransactionFile(file, text, label, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('Refusing to write a ' + label + ' larger than its ' + maxBytes + '-byte limit.')
  }
  const directory = dirname(file)
  const parent = await lstat(directory)
  if (!parent.isDirectory() || parent.isSymbolicLink()) {
    throw new Error('Refusing to write a transaction file into an unsafe directory.')
  }
  const existing = await lstat(file).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (existing && (!existing.isFile() || existing.isSymbolicLink() ||
      (Number.isFinite(existing.nlink) && existing.nlink > 1))) {
    throw new Error('Refusing to replace a non-regular or linked ' + label + '.')
  }
  const temporary = join(directory, '.' + basename(file) + '.' + process.pid + '.' + randomUUID() + '.tmp')
  try {
    await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    const current = await lstat(file).catch((error) => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (current && (!current.isFile() || current.isSymbolicLink() ||
        (Number.isFinite(current.nlink) && current.nlink > 1))) {
      throw new Error('Refusing to replace a non-regular or linked ' + label + '.')
    }
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}



/**
 * Refuse audit locations that could redirect reads or writes to unrelated data.
 * The audit trail is metadata-only, but it is still a persistent write surface.
 */
async function assertSafeAuditPath(root, file) {
  const rootStat = await lstat(root).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Refusing to use a missing, non-directory, or symbolic-link audit root.')
  }

  const fileStat = await lstat(file).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (fileStat && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new Error('Refusing to read or write an audit trail that is not a regular file.')
  }
  if (fileStat && Number.isFinite(fileStat.nlink) && fileStat.nlink > 1) {
    throw new Error('Refusing to write an audit trail with multiple hard links.')
  }
}

const AUDIT_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number'
  ? fsConstants.O_NOFOLLOW
  : 0

/**
 * One deletion failure with a stable code and caller-facing message.
 *
 * The Gateway forwards any thrown value carrying the protocol's structural
 * Remote marker unchanged, so `code` crosses the wire instead of folding into
 * `gateway/internal`; a plain Error would lose it.
 */
class SessionDeleteError extends Error {
  /**
   * @param code - stable failure code the browser localizes.
   * @param message - diagnostic text, also the browser's fallback copy.
   * @param details - structured payload for the dialog.
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SessionDeleteError'
    this.code = code
    this.details = details
    // Cross-bundle identification: the Gateway tests this marker rather than
    // `instanceof`, because the protocol package resolves separately.
    this.isDSHRemoteError = true
  }
}

/** Read an optional service without failing when the composition lacks it. */
function optionalService(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** Pause for `ms` milliseconds. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Whether a filesystem failure is worth retrying while the writer settles. */
function isRetryableRemoveFailure(error) {
  const code = error?.code
  return typeof code === 'string' && RETRYABLE_REMOVE_CODES.has(code)
}

/** The back-off delay before attempt `attempt` (0-based). */
function removeRetryDelay(attempt) {
  return Math.min(REMOVE_RETRY_BASE_MS * 2 ** attempt, REMOVE_RETRY_MAX_MS)
}

/**
 * Whether two absolute paths name the same location.
 *
 * Windows filesystems are case-insensitive, so `C:\Sessions` and
 * `c:\sessions` are one directory; POSIX filesystems are case-sensitive.
 * Comparing case-insensitively on Windows keeps a differently-cased path
 * from slipping past a containment or identity check.
 * @param left - first absolute path.
 * @param right - second absolute path.
 * @returns whether both name the same location.
 */
function samePath(left, right) {
  if (process.platform === 'win32') return left.toLowerCase() === right.toLowerCase()
  return left === right
}

/**
 * Whether `target` lies strictly inside `root`.
 *
 * `path.relative` is the containment primitive: it yields a relative path
 * only when the target is a descendant of the root, an empty string when
 * they are the same path, and an absolute path when the target escapes it.
 * The comparison follows the platform's own case rules, so it is
 * case-insensitive on Windows and case-sensitive on POSIX.
 * @param root - the absolute directory that must contain the target.
 * @param target - the absolute path to test.
 * @returns whether the target is a strict descendant of the root.
 */
function isInside(root, target) {
  const rel = relative(root, target)
  if (rel === '' || rel === undefined) return false
  if (isAbsolute(rel)) return false
  if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) return false
  return true
}

/**
 * Resolve a path through every existing filesystem component.
 *
 * `path.resolve()` only normalizes strings; it does not follow a symlink in
 * an ancestor directory. Resolve the nearest existing ancestor and append
 * the missing suffix so delete and restore checks cannot be bypassed by a
 * project-directory symlink.
 * @param rawPath - an absolute or relative path to resolve.
 * @returns the path as it resolves on the filesystem.
 */
async function resolveThroughExistingAncestors(rawPath) {
  let current = resolve(rawPath)
  const suffix = []
  while (true) {
    try {
      const actual = await realpath(current)
      return resolve(actual, ...suffix.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) throw error
      suffix.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * Encode an arbitrary string as one safe path segment.
 *
 * A session id is not validated by the Host, so it may contain separators,
 * `..` or NUL. Escaping it the way the store escapes its own path segments
 * keeps a hostile id from naming a directory outside the trash root. Windows
 * device basenames also need a prefix: names such as `CON.txt` are reserved
 * even when an extension is present.
 * @param raw - the string to encode; must not be empty.
 * @returns one filesystem-safe path segment.
 */
function safeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index++) {
    const ch = raw[index]
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${raw.charCodeAt(index).toString(16).toUpperCase().padStart(4, '0')}`
  }
  const segment = out === '' ? '~0000' : out
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
    ? `~${segment}`
    : segment
}

/**
 * Order two trash entries, newest first.
 *
 * The deletion time decides, and the entry name breaks a tie, so two entries
 * created in the same millisecond still have a stable order.
 * @param left - the first entry.
 * @param right - the second entry.
 * @returns the comparison result.
 */
function compareTrashEntries(left, right) {
  if (left.deletedAt !== right.deletedAt) return left.deletedAt < right.deletedAt ? 1 : -1
  if (left.trashId === right.trashId) return 0
  return left.trashId < right.trashId ? 1 : -1
}

/**
 * The trash entry name for one session.
 *
 * The timestamp suffix keeps two deletions of the same id from colliding,
 * and the encoded segment keeps an arbitrary id from escaping the trash.
 * @param sessionId - durable Session identity.
 * @param slug - the filesystem-safe timestamp of the entry.
 * @param attempt - the collision counter of the name.
 * @returns one directory name inside the trash root.
 */
function trashEntryName(sessionId, slug, attempt) {
  const segment = safeSegment(sessionId).slice(0, TRASH_NAME_LIMIT)
  return attempt === 0 ? `${segment}-${slug}` : `${segment}-${slug}-${attempt}`
}

/**
 * The identifying part of a session header.
 *
 * Only identity, workspace and lineage fields are retained in the manifest.
 * The bounded display title is stored separately for the Trash UI; message
 * events and unrelated Session header fields are never copied.
 * @param header - the stored session header.
 * @returns the reduced header.
 */
function reducedHeader(header) {
  if (!header || typeof header !== 'object') return {}
  const kept = {}
  if (typeof header.id === 'string') kept.id = header.id
  if (typeof header.cwd === 'string') kept.cwd = header.cwd
  if (typeof header.createdAt === 'number') kept.createdAt = header.createdAt
  if (typeof header.parentSession === 'string') kept.parentSession = header.parentSession
  return kept
}

/**
 * Capture the dependencies admitted by the plugin's inject scope before the
 * API Gateway replaces the Service's public ctx with a per-call context.
 *
 * Reflect.get(name) bypasses the inject check but still resolves from the
 * plugin context at construction time. The resulting service references are
 * stored under a Symbol so Cordis's traceable Service proxy does not rebind
 * them when a Remote method is invoked.
 * @param ctx - the plugin context passed to apply().
 * @returns a plain, stable dependency facade.
 */
/**
 * Capture the public AgentHandle returned by every production Agent creation path.
 * The Session Controller exposes only a bare Agent after resume, so observing
 * `agent/created` is not enough to later perform the owner's ordered teardown.
 * @param agents - the Host AgentRegistry service.
 * @param fallbackContext - plugin context used only when the registry has no owner context.
 * @returns the shared tracker, or undefined when the service cannot be instrumented safely.
 */
function installAgentHandleTracking(agents, fallbackContext) {
  if (agents === null || (typeof agents !== 'object' && typeof agents !== 'function')) return undefined
  // ctx.agents is a Cordis traceable Service proxy. Defining methods on that
  // proxy is not sufficient when creation is initiated through another
  // owner's shadow context; patch the exact registered service target instead.
  const registry = agents[Symbol.for('cordis.original')] ?? agents
  let tracker
  try { tracker = registry[AGENT_HANDLE_TRACKER] } catch { tracker = undefined }
  if (tracker?.handles instanceof Map) return tracker
  tracker = { handles: new Map(), wrapped: new Set(), observing: false }
  try { Object.defineProperty(registry, AGENT_HANDLE_TRACKER, { configurable: true, value: tracker }) }
  catch (error) {
    fallbackContext?.logger?.warn(`sessionDelete: AgentHandle tracking is unavailable: ${String(error)}`)
    return undefined
  }
  let wrappedCount = 0
  for (const methodName of ['create', 'resume', 'createFromData']) {
    let original
    try { original = registry[methodName] } catch { original = undefined }
    if (typeof original !== 'function') continue
    const wrapped = async function (...args) {
      const handle = await Reflect.apply(original, this, args)
      const id = handle?.agent?.id
      if (typeof id === 'string' && typeof handle?.dispose === 'function') tracker.handles.set(id, handle)
      return handle
    }
    try {
      Object.defineProperty(registry, methodName, { configurable: true, writable: true, value: wrapped })
      tracker.wrapped.add(methodName)
      wrappedCount += 1
    } catch (error) {
      fallbackContext?.logger?.warn(`sessionDelete: could not observe agents.${methodName}(): ${String(error)}`)
    }
  }
  let ownerContext
  try { ownerContext = registry.ctx } catch { ownerContext = undefined }
  ownerContext ??= fallbackContext
  if (ownerContext && typeof ownerContext.on === 'function' && !tracker.observing) {
    try {
      ownerContext.on('agent/disposed', ({ agent }) => {
        const id = agent?.id
        if (typeof id !== 'string') return
        const current = tracker.handles.get(id)
        if (current?.agent === agent) tracker.handles.delete(id)
      })
      tracker.observing = true
    } catch (error) {
      fallbackContext?.logger?.warn(`sessionDelete: could not observe agent disposal events: ${String(error)}`)
    }
  }
  if (wrappedCount === 0) fallbackContext?.logger?.warn('sessionDelete: no public Agent creation methods could be wrapped; live Agent deletion will fail closed')
  return tracker
}

/**
 * Unwrap a Cordis-traced Service without reading its caller-rebound ctx view.
 * @param service - the injected Service view or its underlying instance.
 * @returns the underlying instance when Cordis exposes it.
 */
function unwrapCordisService(service) {
  try {
    return service?.[Symbol.for('cordis.original')] ?? service
  } catch {
    return service
  }
}

/**
 * Observe the private Agent-controller slot at the Service boundary. DSH 0.3
 * assigns it asynchronously from SessionController's Service.init(), so an
 * eager read during plugin construction can run too early. An own-property
 * accessor preserves normal reads/writes and binds the exact AgentRegistry
 * immediately when Host initialization assigns the controller.
 * @param sessionController - injected Cordis Service view.
 * @param onRegistry - callback receiving the exact registry after initialization.
 * @returns whether the slot is observable.
 */
function installSessionControllerAgentControllerHook(sessionController, onRegistry) {
  const controller = unwrapCordisService(sessionController)
  if (controller === null || (typeof controller !== 'object' && typeof controller !== 'function')) return false
  let current
  try { current = controller.agents } catch { current = undefined }
  const bind = (agentController) => {
    const registry = resolveSessionControllerAgentRegistryFromAgentController(agentController)
    if (registry !== undefined) onRegistry(registry)
  }
  bind(current)
  try {
    if (controller[SESSION_CONTROLLER_AGENT_CONTROLLER_HOOK]) return true
  } catch {}
  let descriptor
  try { descriptor = Object.getOwnPropertyDescriptor(controller, 'agents') } catch { descriptor = undefined }
  if (descriptor?.configurable === false) return current !== undefined
  if (descriptor !== undefined && !('value' in descriptor)) return current !== undefined
  if (descriptor !== undefined && descriptor.writable === false) return current !== undefined
  const initial = descriptor?.value ?? current
  let agentController = initial
  try {
    Object.defineProperty(controller, 'agents', {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get() { return agentController },
      set(value) {
        agentController = value
        bind(value)
      },
    })
    Object.defineProperty(controller, SESSION_CONTROLLER_AGENT_CONTROLLER_HOOK, {
      configurable: true,
      value: true,
    })
    return true
  } catch {
    return current !== undefined
  }
}

function captureOwnerServices(ctx) {
  const services = Object.create(null)
  const names = [
    'sessionPersistence',
    'sessions',
    'workspaceRegistry',
    'sessionController',
    'fileUploads',
    'attachments',
    'fs',
    'storageDomain',
    'agents',
  ]
  for (const name of names) {
    let value
    try {
      value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      value = undefined
    }
    if (value === undefined) {
      try {
        value = ctx?.[name]
      } catch {
        value = undefined
      }
    }
    services[name] = value
  }
  try { services.logger = ctx?.logger } catch { services.logger = undefined }
  // Keep a live binding because SessionController assigns its ApiSessionAgentController
  // from asynchronous Service.init(), which may run after this plugin's constructor.
  const agentBinding = { registry: services.agents, tracker: undefined }
  Object.defineProperty(services, 'agents', {
    configurable: false,
    enumerable: true,
    get: () => agentBinding.registry,
  })
  Object.defineProperty(services, 'agentHandleTracker', {
    configurable: false,
    enumerable: true,
    get: () => agentBinding.tracker,
  })
  const bindAgentRegistry = (registry) => {
    if (registry === undefined || registry === null) return
    agentBinding.registry = registry
    agentBinding.tracker = installAgentHandleTracking(registry, ctx)
  }
  // The injected SessionController can be a Cordis scope view. Observe both
  // that view and the root Host service, which is the instance Web calls use.
  const rootContext = resolveCordisRootContext(ctx)
  const rootSessionController = resolveCordisService(rootContext, 'sessionController')
  installSessionControllerAgentControllerHook(rootSessionController, bindAgentRegistry)
  const bindCurrentSessionControllerAgentRegistry = () => {
    const registry = resolveSessionControllerAgentRegistry(services.sessionController, rootContext)
    if (registry === undefined || registry === null) return false
    bindAgentRegistry(registry)
    return true
  }
  services.bindSessionControllerAgentRegistry = bindCurrentSessionControllerAgentRegistry
  services.inspectSessionControllerBinding = () => {
    let injectedController
    try { injectedController = unwrapCordisService(services.sessionController) } catch { injectedController = undefined }
    let rootController
    try { rootController = unwrapCordisService(resolveCordisService(rootContext, 'sessionController')) } catch { rootController = undefined }
    let injectedAgentController
    let rootAgentController
    try { injectedAgentController = injectedController?.agents } catch {}
    try { rootAgentController = rootController?.agents } catch {}
    return {
      rootContextPresent: rootContext !== undefined && rootContext !== null,
      rootServicePresent: rootController !== undefined && rootController !== null,
      injectedServicePresent: injectedController !== undefined && injectedController !== null,
      sameController: rootController === injectedController,
      rootAgentControllerPresent: rootAgentController !== undefined && rootAgentController !== null,
      injectedAgentControllerPresent: injectedAgentController !== undefined && injectedAgentController !== null,
      rootRegistryPresent: resolveSessionControllerAgentRegistryFromAgentController(rootAgentController) !== undefined,
      injectedRegistryPresent: resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController) !== undefined,
      boundRegistryPresent: agentBinding.registry !== undefined && agentBinding.registry !== null,
      sameRootAndInjectedRegistry: unwrapCordisService(
        resolveSessionControllerAgentRegistryFromAgentController(rootAgentController),
      ) === unwrapCordisService(resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController)),
      sameBoundRegistryAsRoot: unwrapCordisService(agentBinding.registry)
        === unwrapCordisService(resolveSessionControllerAgentRegistryFromAgentController(rootAgentController)),
      sameBoundRegistryAsInjected: unwrapCordisService(agentBinding.registry)
        === unwrapCordisService(resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController)),
      trackerWrapped: [...(agentBinding.tracker?.wrapped ?? [])],
      trackedSessionIds: [...(agentBinding.tracker?.handles?.keys() ?? [])],
      getRootContext: () => rootContext,
      getRootController: () => rootController,
      getInjectedController: () => injectedController,
      getRootRegistry: () => resolveSessionControllerAgentRegistryFromAgentController(rootAgentController),
      getInjectedRegistry: () => resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController),
      getBoundRegistry: () => agentBinding.registry,
    }
  }
  // The injected AgentRegistry is only a fallback. Capture the registry from
  // ApiSessionAgentController as soon as DSH finishes assigning that owner.
  bindAgentRegistry(services.agents)
  installSessionControllerAgentControllerHook(services.sessionController, bindAgentRegistry)
  bindCurrentSessionControllerAgentRegistry()
  services.fileUploadTracker = installFileUploadTracking(services.fileUploads, services.logger)
  services.workspaceFileTracker = installFileSystemTracking(services.fs, services.logger, ctx)
  for (const name of ['waterfall', 'parallel', 'emit']) {
    try {
      const method = ctx?.[name]
      services[name] = typeof method === 'function' ? method.bind(ctx) : undefined
    } catch {
      services[name] = undefined
    }
  }
  services.get = (name) => services[name]
  return Object.freeze(services)
}

class SessionDeleteService {
  /**
   * @param ctx - the owning plugin context.
   * @param config - the plugin's configuration.
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    // Snapshot injected services before a Gateway call can shadow this.ctx.
    this[OWNER_SERVICES] = captureOwnerServices(ctx)
    this.name = SERVICE_KEY
    /** Deletions in flight, so two clicks cannot interleave their steps. */
    this.inflight = new Map()
    /** Trash mutations in flight, keyed by action and session id. */
    this.trashOps = new Map()
    /** Session locks held by this process are coordinated by the filesystem. */
    this.processLockTokens = new Map()
    /** Whether the artifact is relocated into a trash or removed outright. */
    this.mode = config?.mode === 'permanent' ? 'permanent' : 'trash'
    /** Days a trashed artifact is kept before the sweep purges it. */
    this.retentionDays = this.readRetentionDays(config?.retentionDays)
    /** Explicit trash root; undefined means "beside the session store". */
    this.configuredTrashRoot = typeof config?.trashRoot === 'string' ? config.trashRoot : undefined
    /** Trashed entries by their trash id. */
    this.trashIndex = new Map()
    /** The newest trash entry per session id. */
    this.trashBySession = new Map()
    /** Whether the trash index has been read at least once. */
    this.trashLoaded = false
    /** One in-process disk refresh shared by overlapping callers. */
    this.trashRefreshPromise = undefined
    /** Counts the index changes, so an overlapping refresh can merge. */
    this.trashRevision = 0
    /** When the last retention sweep ran. */
    this.lastSweepAt = 0
    /** The last timestamp handed out, so entry names never repeat. */
    this.lastStampAt = 0
    /** The retention sweep currently running, if any. */
    this.sweepPromise = undefined
    /** How many records the audit trail holds, once it has been counted. */
    this.auditRecords = undefined
    this.typertRemote = Object.freeze({
      service: this,
      serviceKey: SERVICE_KEY,
      namespace: NAMESPACE,
    })
  }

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
   * Tell an optional Host attachment provider that a Session artifact is now
   * irreversibly gone. Failure is fail-soft: stale owners are safe leaks, while
   * releasing before artifact removal would risk deleting still-restorable data.
   * @param sessionId - permanently purged Session identity.
   * @returns whether a provider accepted the owner-release notification.
   */
  async releaseAttachmentOwnersAfterPurge(sessionId) {
    const fileUploads = this[OWNER_SERVICES].fileUploads
    if (typeof fileUploads?.onSessionPermanentlyPurged !== 'function') return undefined
    try {
      return await fileUploads.onSessionPermanentlyPurged(sessionId) === true
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: session "${sessionId}" was purged, but attachment-owner release failed; references remain retained: ${String(error)}`,
      )
      return false
    }
  }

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
  }

  /** A filesystem-safe, fixed-length lock name for an arbitrary session id. */
  async processLockPath(sessionId) {
    const key = createHash('sha256').update(sessionId).digest('hex')
    return join(await this.processLockRoot(), `${key}.lock`)
  }

  /** Whether a PID is still present on this host; uncertain errors fail safe. */
  isProcessAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return true
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error?.code === 'ESRCH' ? false : true
    }
  }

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
  }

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
  }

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
  }

  /** Run a session mutation while holding its cross-process filesystem lock. */
  async withProcessLock(sessionId, run) {
    const release = await this.acquireProcessLock(sessionId)
    try {
      return await run()
    } finally {
      await release()
    }
  }

  /** Serialize audit append-and-trim across every process sharing the store. */
  async withAuditLock(run) {
    const lockPath = join(await this.processLockRoot(), 'audit-trail.lock')
    const release = await this.acquireProcessLockAt(lockPath, 'audit trail')
    try {
      return await run()
    } finally {
      await release()
    }
  }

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
  }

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

  /**
   * Read and bound the retention window from the configuration.
   *
   * A negative or non-numeric value falls back to the default. Large finite
   * values are capped as well: an effectively permanent Trash would otherwise
   * grow without a practical retention limit.
   * @param value - the configured number of days.
   * @returns the retention window in days.
   */
  readRetentionDays(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return DEFAULT_RETENTION_DAYS
    }
    const days = Math.floor(value)
    if (days > MAX_RETENTION_DAYS) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: retentionDays exceeds the maximum of ${MAX_RETENTION_DAYS}; it was clamped to ${MAX_RETENTION_DAYS} days`,
      )
      return MAX_RETENTION_DAYS
    }
    return days
  }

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

  /**
   * Remove one session from the live session and agent stores.
   * @param sessionId - durable Session identity.
   */
  /**
   * Fully release a live Agent through the public handle returned to its owner.
   * @param sessionId - durable Session identity.
   * @param agent - the exact Agent currently published for this Session.
   */
  async disposeLiveAgent(sessionId, agent) {
    const ctx = this[OWNER_SERVICES]
    // Last-chance refresh is safe and idempotent; a missing handle still fails closed.
    try { ctx.bindSessionControllerAgentRegistry?.() } catch {}
    const tracker = ctx.agentHandleTracker
    const handle = tracker?.handles?.get(sessionId)
    if (!handle || handle.agent !== agent || typeof handle.dispose !== 'function') {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: live Agent "${sessionId}" has no captured public AgentHandle; nothing was removed`,
        { sessionId, reason: 'missing-agent-handle' },
      )
    }
    try {
      await handle.dispose()
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the owner of live Agent "${sessionId}" could not finish teardown; nothing was removed`,
        { sessionId, reason: 'agent-dispose-failed', causeName: error?.name },
      )
    }
    tracker.handles.delete(sessionId)
    const agents = optionalService(ctx, 'agents')
    const sessions = optionalService(ctx, 'sessions')
    if (agents?.get?.(sessionId) !== undefined || sessions?.get?.(sessionId) !== undefined) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the live Agent "${sessionId}" did not fully leave its Host registries; nothing was removed`,
        { sessionId, reason: 'agent-still-registered' },
      )
    }
  }

  /**
   * Detach a live Session that has no Agent, using its exact Store capability.
   * @param sessionId - durable Session identity.
   */
  detachSession(sessionId) {
    const ctx = this[OWNER_SERVICES]
    const sessions = optionalService(ctx, 'sessions')
    const entry = sessions?.store?.get(sessionId)
    if (!entry) {
      if (sessions?.get?.(sessionId) !== undefined) {
        throw new SessionDeleteError(
          'session-delete/live-owner-unavailable',
          `sessionDelete: the live Session "${sessionId}" has no exact detach capability; nothing was removed`,
          { sessionId, reason: 'missing-session-entry' },
        )
      }
      return
    }
    try {
      if (typeof entry.detach === 'function') entry.detach()
      else if (typeof sessions.detachEntered === 'function') sessions.detachEntered(entry)
      else throw new Error('The Session Store exposes no detach capability.')
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the live Session "${sessionId}" could not be detached safely; nothing was removed`,
        { sessionId, reason: 'session-detach-failed', causeName: error?.name },
      )
    }
    if (sessions.get?.(sessionId) !== undefined) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the live Session "${sessionId}" remained registered after detach; nothing was removed`,
        { sessionId, reason: 'session-still-registered' },
      )
    }
  }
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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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

  /**
   * Drop the stored projection-cache record of one session.
   *
   * A live session's disposal checkpoint is written asynchronously right after
   * the detach, so one delete can be followed by the row reappearing. The row
   * is re-checked until it stays gone; a row that survives the whole budget is
   * only logged, because the log is already deleted and every reader
   * re-validates a cached row against the header — a stale hint must not turn
   * a successful deletion into a failure.
   * @param sessionId - durable Session identity.
   */
  async removeProjectionCache(sessionId) {
    const storageDomain = optionalService(this[OWNER_SERVICES], 'storageDomain')
    if (!storageDomain || typeof storageDomain.get !== 'function') return true
    let table
    try {
      const domain = storageDomain.get('session_projcache')
      if (!domain || typeof domain.table !== 'function') return true
      table = domain.table('sessions')
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn(
        `sessionDelete: opening the projection cache for "${sessionId}" failed: ${String(error)}`,
      )
      return false
    }
    for (let attempt = 0; attempt < CACHE_ATTEMPTS; attempt++) {
      try {
        if (table.get(sessionId) === undefined) return true
        await table.delete(sessionId)
      } catch (error) {
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: dropping the projection cache of "${sessionId}" failed: ${String(error)}`,
        )
        return false
      }
      if (attempt < CACHE_ATTEMPTS - 1) await delay(CACHE_RETRY_MS)
    }
    try {
      if (table.get(sessionId) !== undefined) {
        this[OWNER_SERVICES].logger?.warn(
          `sessionDelete: projection cache row for "${sessionId}" survived deletion; it is re-validated on the next read`,
        )
        return false
      }
    } catch {
      // A closed domain cannot hold a stale row for the browser either.
    }
    return true
  }

  /**
   * Stored sessions whose header names `sessionId` as their parent.
   *
   * Deleting a parent does not delete its forks; naming them lets the browser
   * say so instead of leaving a silently orphaned lineage. The list is capped
   * so one deletion cannot drag an unbounded number of ids across the wire;
   * the true count is reported next to the capped list.
   * @param sessionId - durable Session identity being deleted.
   * @returns the capped child ids and their true count.
   */
  async listChildren(sessionId) {
    const persistence = this[OWNER_SERVICES].sessionPersistence
    if (!persistence || typeof persistence.list !== 'function') return { ids: [], count: 0 }
    try {
      const snapshots = await persistence.list()
      const ids = snapshots
        .map((snapshot) => snapshot?.header)
        .filter((header) => header && header.id !== sessionId && header.parentSession === sessionId)
        .map((header) => header.id)
      return { ids: ids.slice(0, CHILD_LIMIT), count: ids.length }
    } catch {
      return { ids: [], count: 0 }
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
  }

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
  }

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
  }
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
  }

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
  }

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
  }

  /**
   * Record one trash entry in the in-memory index.
   * @param entry - the entry that now exists on the disk.
   */
  rememberTrashEntry(entry) {
    this.trashIndex.set(entry.trashId, entry)
    this.trashBySession.set(entry.sessionId, entry)
    this.trashLoaded = true
    this.trashRevision += 1
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

  /**
   * Append one record to the audit trail.
   *
   * The trail records what happened, never what was said: only ids, counts
   * and timestamps are written, so the file can be kept on disk without
   * carrying conversation content. A failing trail never fails the action it
   * describes.
   * @param action - the mutation that was attempted.
   * @param sessionId - durable Session identity.
   * @param ok - whether the mutation succeeded.
   * @param extra - the optional code, child count and mode.
   */
  async audit(action, sessionId, ok, extra = {}) {
    const root = this.trashRoot()
    if (root === undefined) return
    const record = {
      at: new Date().toISOString(),
      action,
      sessionId,
      ok,
      ...(typeof extra.code === 'string' ? { code: extra.code } : {}),
      ...(typeof extra.children === 'number' ? { children: extra.children } : {}),
      ...(typeof extra.mode === 'string' ? { mode: extra.mode } : {}),
      ...(Number.isSafeInteger(extra.attempts) && extra.attempts > 0 ? { attempts: extra.attempts } : {}),
      ...(extra.partial === true ? { partial: true } : {}),
    }
    const line = JSON.stringify(record) + '\n'
    const recordBytes = Buffer.byteLength(line, 'utf8')
    try {
      await this.withAuditLock(async () => {
        if (recordBytes > AUDIT_MAX_RECORD_BYTES) {
          throw new Error('Refusing an audit record larger than 8 KiB.')
        }
        const safeRoot = await this.resolveTrashRoot({ create: true })
        if (safeRoot === undefined) throw new Error('The Session Store root is unavailable.')
        const file = join(safeRoot, AUDIT_FILE_NAME)
        await assertSafeAuditPath(safeRoot, file)
        const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND |
          fsConstants.O_CREAT | AUDIT_NOFOLLOW
        const handle = await open(file, flags, 0o600)
        try {
          const fileStat = await handle.stat()
          if (!fileStat.isFile() || (Number.isFinite(fileStat.nlink) && fileStat.nlink > 1)) {
            throw new Error('Refusing to append to an unsafe audit trail file.')
          }
          if (fileStat.size + recordBytes > AUDIT_MAX_BYTES) {
            throw new Error('Audit trail reached its 1 MiB storage limit; preserving existing records.')
          }
          await handle.writeFile(line, 'utf8')
        } finally {
          await handle.close()
        }
        this.auditRecords = undefined
        await this.trimAudit(file)
      })
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn('sessionDelete: writing the audit trail failed: ' + String(error))
    }
  }


  async trimAudit(file) {
    let text
    await assertSafeAuditPath(dirname(file), file)
    if (this.auditRecords === undefined) {
      text = await this.readAuditTrail(file)
      this.auditRecords =
        text === undefined ? 0 : text.split('\n').filter((line) => line.length > 0).length
    } else {
      this.auditRecords += 1
    }
    if (this.auditRecords <= AUDIT_MAX_RECORDS) return
    if (text === undefined) {
      text = await this.readAuditTrail(file)
      if (text === undefined) {
        this.auditRecords = 0
        return
      }
    }
    const lines = text.split('\n').filter((line) => line.length > 0)
    const kept = lines.slice(Math.floor(lines.length / 2))
    const temporary = join(dirname(file), '.' + AUDIT_FILE_NAME + '.' + process.pid + '.' + randomUUID() + '.tmp')
    try {
      await writeFile(temporary, kept.join('\n') + '\n', {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      })
      await assertSafeAuditPath(dirname(file), file)
      await rename(temporary, file)
      this.auditRecords = kept.length
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn('sessionDelete: trimming the audit trail failed: ' + String(error))
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  }

  /**
   * Read the whole audit trail, or undefined when it cannot be read.
   * @param file - the audit trail file.
   * @returns the file's text, or undefined.
   */
  async readAuditTrail(file) {
    let handle
    try {
      await assertSafeAuditPath(dirname(file), file)
      handle = await open(file, fsConstants.O_RDONLY | AUDIT_NOFOLLOW)
      const fileStat = await handle.stat()
      if (!fileStat.isFile() || (Number.isFinite(fileStat.nlink) && fileStat.nlink > 1)) {
        throw new Error('Refusing to read an unsafe audit trail file.')
      }
      if (fileStat.size > AUDIT_MAX_BYTES) {
        throw new Error(`Audit trail exceeds its ${AUDIT_MAX_BYTES / 1024 / 1024} MiB read limit.`)
      }
      const bytes = Buffer.allocUnsafe(AUDIT_MAX_BYTES + 1)
      let total = 0
      while (total < bytes.length) {
        const { bytesRead } = await handle.read(bytes, total, bytes.length - total, null)
        if (bytesRead === 0) break
        total += bytesRead
      }
      if (total > AUDIT_MAX_BYTES) {
        throw new Error(`Audit trail grew beyond its ${AUDIT_MAX_BYTES / 1024 / 1024} MiB read limit.`)
      }
      return bytes.subarray(0, total).toString('utf8')
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => {})
    }
  }
}

// Declare the Remote methods for the API Gateway's runtime dispatch. The
// marker format is the Typert protocol's public, versioned descriptor: a
// frozen record on the class prototype naming the exported methods. The
// `resources` reader is called with the method's positional arguments
// (`read(reader, positional)` in the Gateway), so for these one-parameter
// methods the reader receives the id string itself. The methods without
// parameters declare no resources and therefore act on the global scope.
Object.defineProperty(SessionDeleteService.prototype, REMOTE_METHODS, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({
        method: 'delete',
        invocation: Object.freeze({ kind: 'direct' }),
        resources: Object.freeze({
          session: (sessionId) => (typeof sessionId === 'string' ? sessionId : undefined),
        }),
      }),
      Object.freeze({
        method: 'deletePermanently',
        invocation: Object.freeze({ kind: 'direct' }),
        resources: Object.freeze({
          session: (sessionId) => (typeof sessionId === 'string' ? sessionId : undefined),
        }),
      }),
      Object.freeze({
        method: 'describe',
        invocation: Object.freeze({ kind: 'direct' }),
        resources: Object.freeze({
          session: (sessionId) => (typeof sessionId === 'string' ? sessionId : undefined),
        }),
      }),
      Object.freeze({
        method: 'restore',
        invocation: Object.freeze({ kind: 'direct' }),
        resources: Object.freeze({
          session: (sessionId) => (typeof sessionId === 'string' ? sessionId : undefined),
        }),
      }),
      Object.freeze({
        method: 'purge',
        invocation: Object.freeze({ kind: 'direct' }),
        resources: Object.freeze({
          session: (sessionId) => (typeof sessionId === 'string' ? sessionId : undefined),
        }),
      }),
      Object.freeze({
        method: 'listTrash',
        invocation: Object.freeze({ kind: 'direct' }),
      }),
    ]),
  }),
})

/**
 * Provide the Cordis root accessor expected by Typert's source-mode Gateway.
 *
 * A Remote call shadows this accessor with its invocation Context; outside a
 * Remote call it must resolve to undefined. The accessor is root-scoped so it
 * remains available for the lifetime of the Host, even if this plugin unloads.
 * Existing accessors belong to other Remote providers and must be preserved.
 *
 * This mirrors bindTypertRemote() without importing the runtime protocol
 * package, keeping the published Host bundle dependency-free.
 * @param ctx - the owning Cordis plugin context.
 */
function provideInvocationAccessor(ctx) {
  const root = ctx?.[Symbol.for('cordis.root')]
  const props = root?.reflect?.props
  if (
    root === undefined
    || props === undefined
    || Object.hasOwn(props, 'invocation')
    || typeof root.accessor !== 'function'
  ) return
  root.accessor('invocation', { get: () => undefined })
}

/**
 * Register the deletion service and let the browser reach it.
 * @param ctx - the owning plugin context.
 * @param config - the plugin's configuration.
 */
export function apply(ctx, config = {}) {
  provideInvocationAccessor(ctx)
  if (config?.mode !== undefined && config.mode !== 'trash' && config.mode !== 'permanent') {
    ctx.logger?.warn(
      `sessionDelete: unknown mode "${String(config.mode)}"; the trash mode is used instead`,
    )
  }
  const service = new SessionDeleteService(ctx, config)
  // Opt-in scope diagnostics for the real Harness Web UI integration job only.
  if (process.env.DSH_SESSION_DELETE_DIAGNOSTICS === '1') {
    try {
    const root = ctx?.[Symbol.for('cordis.root')]
    const rootController = resolveCordisService(root, 'sessionController')
    const localController = resolveCordisService(ctx, 'sessionController')
    const rootRegistry = resolveSessionControllerAgentRegistryFromAgentController(
      unwrapCordisService(rootController)?.agents,
    )
    const localRegistry = resolveSessionControllerAgentRegistryFromAgentController(
      unwrapCordisService(localController)?.agents,
    )
    console.error('[Session Delete] apply-scope diagnostic:', JSON.stringify({
      contextName: ctx?.fiber?.name,
      rootContextPresent: root !== undefined && root !== null,
      rootIsSelf: root === ctx,
      rootControllerPresent: rootController !== undefined && rootController !== null,
      localControllerPresent: localController !== undefined && localController !== null,
      sameController: unwrapCordisService(rootController) === unwrapCordisService(localController),
      rootRegistryPresent: rootRegistry !== undefined && rootRegistry !== null,
      localRegistryPresent: localRegistry !== undefined && localRegistry !== null,
      capturedControllerPresent: service[OWNER_SERVICES]?.sessionController !== undefined,
      capturedRegistryPresent: service[OWNER_SERVICES]?.agents !== undefined,
      capturedTrackerPresent: service[OWNER_SERVICES]?.agentHandleTracker !== undefined,
    }))
    } catch (error) {
      console.error('[Session Delete] apply-scope diagnostic failed:', String(error))
    }
  }
  // Bind the service to the calling context the way a Cordis Service does, so
  // the API Gateway reaches it through the same traced proxy.
  Object.defineProperty(service, TRACKER, {
    value: { associate: SERVICE_KEY, property: 'ctx' },
  })
  ctx.reflect.provide(SERVICE_KEY, service, undefined)
  // Prime the trash index immediately; the host's ready hook performs
  // reconciliation only after workspace and storage services are available.
  service.refreshTrash().catch((error) => {
    ctx.logger?.warn(`sessionDelete: reading the trash failed: ${String(error)}`)
  })
  if (typeof ctx.on === 'function') {
    ctx.on('ready', () => {
      // Re-read the exact SessionController owner registry after Host startup.
      // If it remains unavailable, live deletion continues to fail closed.
      try { service[OWNER_SERVICES]?.bindSessionControllerAgentRegistry?.() } catch {}
      return service.reconcileStartup().catch((error) => {
        ctx.logger?.warn(`sessionDelete: startup recovery failed: ${String(error)}`)
      })
    })
  }
}
