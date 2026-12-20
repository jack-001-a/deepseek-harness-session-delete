/**
 * Shared filesystem-safety primitives for Session Delete.
 *
 * These helpers validate filesystem identity and containment, read bounded
 * metadata without following final-component links, and compare artifact
 * trees under explicit resource limits. They are independent of Cordis and
 * of the SessionDeleteService transaction orchestration.
 */
import { Buffer } from 'node:buffer'
import { constants as fsConstants } from 'node:fs'
import {
  lstat,
  open,
  opendir,
  readlink,
  realpath,
  mkdir,
  writeFile,
  rename,
  rm,
} from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Read a small transaction file without following links or trusting its size.
 */
export async function readBoundedTransactionFile(file, maxBytes, label) {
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
/** Maximum nesting depth accepted during an artifact tree comparison. */
const ARTIFACT_COMPARE_MAX_DEPTH = 128
/** Fixed-size read buffer used while comparing artifact file contents. */
const ARTIFACT_COMPARE_CHUNK_BYTES = 64 * 1024

export function sameFileIdentity(left, right) {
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
export async function compareArtifactTrees(left, right, budget, depth = 0) {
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
export function snapshotArtifactIdentity(stats) {
  const kind = stats.isDirectory() ? 'directory'
    : stats.isFile() ? 'file'
      : stats.isSymbolicLink() ? 'symlink'
        : 'other'
  return { dev: stats.dev, ino: stats.ino, kind }
}

/** Whether a path still names the same filesystem object recorded by a restore transaction. */
export function matchesArtifactIdentity(identity, current) {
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
export function matchesTrashMoveSnapshot(identity, current) {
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
export async function assertSafeTrashEntryDirectory(root, entry) {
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
export async function prepareSafeTrashRoot(root) {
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
export async function validateTrashRootOutsideStore(root, storeRoot) {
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
export async function writeAtomicTransactionFile(file, text, label, maxBytes) {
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
export function samePath(left, right) {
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
export function isInside(root, target) {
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
export async function resolveThroughExistingAncestors(rawPath) {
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
