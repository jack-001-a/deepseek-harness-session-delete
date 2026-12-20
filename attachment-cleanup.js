/**
 * Reference-aware cleanup for the shipped local Harness attachment provider.
 * This module deletes only content-addressed attachments attributable to one
 * Session; it never scans or removes arbitrary workspace paths.
 */
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ATTACHMENT_DIGEST_PATTERN, AttachmentCleanupError, collectAttachmentReferences } from './attachment-reference-inventory.js'
export { AttachmentCleanupError, collectAttachmentReferences } from './attachment-reference-inventory.js'
export { executeWorkspaceFileCleanup, installFileSystemTracking, installFileUploadTracking } from './attachment-tracking.js'

const READ_BATCH = 512

/** Compare canonical paths using the host filesystem's case semantics. */
function sameRelativePath(left, right) {
  const normalize = value => String(value).split(sep).join('/')
  const a = normalize(left)
  const b = normalize(right)
  return process.platform === 'win32'
    ? a.toLocaleLowerCase('en-US') === b.toLocaleLowerCase('en-US')
    : a === b
}


async function readHandleEvents(handle) {
  const events = []
  let offset = 0
  while (true) {
    const page = await handle.read(offset, READ_BATCH)
    const batch = Array.isArray(page?.events) ? page.events : []
    if (batch.length === 0) break
    events.push(...batch)
    offset += batch.length
    if (batch.length < READ_BATCH) break
  }
  return events
}

async function readLiveSessionEvents(session) {
  if (typeof session?.readEvents !== 'function') {
    throw new AttachmentCleanupError('The live Session does not expose its event snapshot.')
  }
  const events = []
  let offset = 0
  while (true) {
    const batch = await session.readEvents(offset, offset + READ_BATCH)
    if (!Array.isArray(batch)) throw new AttachmentCleanupError('The live Session returned an invalid event snapshot.')
    if (batch.length === 0) break
    events.push(...batch)
    offset += batch.length
    if (batch.length < READ_BATCH) break
  }
  return events
}

/**
 * Pin every other stored Session with a write handle while building the owner
 * index. A live writer or unreadable Session makes deletion unavailable.
 */
export async function prepareAttachmentCleanup({
  sessionId,
  session,
  persistence,
  agents,
  tracker,
  workspaceFileTracker,
  trashCount = 0,
}) {
  if (tracker?.pendingFor?.(sessionId) > 0) {
    throw new AttachmentCleanupError('A file upload for this chat is still in progress. Wait for it to finish and retry.')
  }
  if (trashCount > 0) {
    throw new AttachmentCleanupError('Other conversations are still in Trash. Permanently clear or restore them before deleting chat files.')
  }
  if (typeof persistence?.list !== 'function' || typeof persistence?.open !== 'function'
    || typeof persistence?.flush !== 'function') {
    throw new AttachmentCleanupError('This Session store cannot provide an exclusive, complete reference inventory.')
  }

  await persistence.flush()
  const firstSnapshots = await persistence.list()
  if (!Array.isArray(firstSnapshots)) throw new AttachmentCleanupError('The Session store returned an invalid inventory.')
  const firstIds = new Set()
  for (const snapshot of firstSnapshots) {
    const id = snapshot?.header?.id
    if (typeof id !== 'string' || id.length === 0 || firstIds.has(id)) {
      throw new AttachmentCleanupError('The Session inventory contains an invalid or duplicate identity.')
    }
    firstIds.add(id)
  }

  const handles = []
  try {
    let targetEvents
    if (session !== undefined) {
      targetEvents = await readLiveSessionEvents(session)
    } else {
      if (!firstIds.has(sessionId)) throw new AttachmentCleanupError('The target Session is not present in the durable inventory.')
      const targetHandle = await persistence.open(sessionId, 'read')
      try { targetEvents = await readHandleEvents(targetHandle) } finally { await targetHandle.close() }
    }
    const targetRefs = collectAttachmentReferences(targetEvents)
    for (const ref of tracker?.refsFor?.(sessionId) ?? []) {
      const item = collectAttachmentReferences(ref)[0]
      if (!item) continue
      const key = item.kind === 'image'
        ? 'image:' + item.attachmentId.slice(7)
        : 'file:' + item.attachmentId.slice(7) + ':' + item.name
      const exists = targetRefs.some(existing => (existing.kind === 'image'
        ? 'image:' + existing.attachmentId.slice(7)
        : 'file:' + existing.attachmentId.slice(7) + ':' + existing.name) === key)
      if (!exists) targetRefs.push(item)
    }
    const hasWorkspaceFiles = (workspaceFileTracker?.filesFor?.(sessionId)?.length ?? 0) > 0
    if (targetRefs.length === 0 && !hasWorkspaceFiles) {
      return { sessionId, targetRefs, otherRefs: [], handles, released: false }
    }

    for (const snapshot of firstSnapshots) {
      const id = snapshot.header.id
      if (id === sessionId) continue
      // A live Agent owns its Session writer and staged upload receipt map.
      // Refuse rather than racing it or tearing down an unrelated chat.
      if (agents?.get?.(id) !== undefined) {
        throw new AttachmentCleanupError('Another chat (' + id + ') is active; stop it before deleting chat files.')
      }
      handles.push(await persistence.open(id, 'write'))
    }

    // A newly-created Session that appeared while locks were acquired would be
    // outside the reference set. Refuse rather than guessing.
    await persistence.flush()
    const secondSnapshots = await persistence.list()
    const secondIds = new Set(secondSnapshots.map(snapshot => snapshot?.header?.id).filter(id => typeof id === 'string'))
    if (secondIds.size !== firstIds.size || [...secondIds].some(id => !firstIds.has(id))) {
      throw new AttachmentCleanupError('The Session inventory changed during cleanup preparation. Retry after activity settles.')
    }

    const otherRefs = []
    for (const handle of handles) {
      otherRefs.push(...collectAttachmentReferences(await readHandleEvents(handle)))
    }
    // Uploads can be durably published before their Session event is appended.
    // The receipt table is process-local and therefore supplements (never
    // replaces) the durable log scan for every other Session as well.
    for (const snapshot of firstSnapshots) {
      const id = snapshot.header.id
      if (id === sessionId) continue
      if (tracker?.pendingFor?.(id) > 0) {
        throw new AttachmentCleanupError(
          'Another chat has a file upload in progress. Wait for it to finish before deleting chat files.',
        )
      }
      for (const ref of tracker?.refsFor?.(id) ?? []) {
        const item = collectAttachmentReferences(ref)[0]
        if (!item) continue
        const key = item.kind === 'image'
          ? 'image:' + item.attachmentId.slice(7)
          : 'file:' + item.attachmentId.slice(7) + ':' + item.name
        const exists = otherRefs.some(existing => (existing.kind === 'image'
          ? 'image:' + existing.attachmentId.slice(7)
          : 'file:' + existing.attachmentId.slice(7) + ':' + existing.name) === key)
        if (!exists) otherRefs.push(item)
      }
    }
    return { sessionId, targetRefs, otherRefs, handles, released: false }
  } catch (error) {
    await Promise.allSettled(handles.map(handle => handle.close()))
    if (error instanceof AttachmentCleanupError) throw error
    throw new AttachmentCleanupError('The complete Session attachment inventory could not be verified: ' + String(error))
  }
}

/** Release the exclusive Session handles acquired by prepareAttachmentCleanup(). */
export async function releaseAttachmentCleanupPlan(plan) {
  if (!plan || plan.released) return
  plan.released = true
  await Promise.allSettled((plan.handles ?? []).map(handle => handle.close()))
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

async function canonicalFile(path, root) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new AttachmentCleanupError('The attachment provider returned a non-absolute path.')
  const resolved = resolve(path)
  const initial = await lstat(resolved)
  if (initial.isSymbolicLink() || !initial.isFile()) throw new AttachmentCleanupError('An attachment path is not a regular, non-symlink file.')
  const actual = await realpath(resolved)
  if (!isWithin(root, actual) || actual === root) throw new AttachmentCleanupError('An attachment path resolves outside its storage root.')
  const info = await lstat(actual)
  if (info.isSymbolicLink() || !info.isFile()
    || info.dev !== initial.dev || info.ino !== initial.ino) {
    throw new AttachmentCleanupError('An attachment path changed identity during canonicalization.')
  }
  return { path: actual, info }
}

async function digestFile(path) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
    bytes += chunk.byteLength
  }
  return { digest: hash.digest('hex'), bytes }
}

function refsByDigest(refs, kind) {
  const result = new Map()
  for (const ref of refs) {
    if (ref.kind !== kind) continue
    const digest = ATTACHMENT_DIGEST_PATTERN.exec(ref.attachmentId)?.[1]
    if (!digest) continue
    const list = result.get(digest) ?? []
    list.push(ref)
    result.set(digest, list)
  }
  return result
}

/**
 * Physically remove target-owned attachments. For generic files, remove only
 * aliases attributable to this Session; keep canonical bytes whenever another
 * owner or an unexplained hard link remains.
 */
export async function executeAttachmentCleanup(plan, attachments) {
  const report = { removedImages: 0, removedFiles: 0, retainedShared: 0, retainedUnsafe: 0 }
  const rootValue = attachments?.root
  if (typeof rootValue !== 'string' || !isAbsolute(rootValue)
    || typeof attachments?.imageHostPath !== 'function'
    || typeof attachments?.fileHostPath !== 'function') {
    throw new AttachmentCleanupError('The mounted attachment provider does not expose verified local-file capabilities.')
  }
  const requestedRoot = resolve(rootValue)
  const requestedRootInfo = await lstat(requestedRoot)
  if (requestedRootInfo.isSymbolicLink() || !requestedRootInfo.isDirectory()) {
    throw new AttachmentCleanupError('The attachment provider root is not a real directory.')
  }
  // Resolve the trusted provider root once. Ancestor junctions/symlinks are
  // canonicalized here; every object and alias below is checked against this
  // canonical root and revalidated by file identity before it is unlinked.
  const rootPath = await realpath(requestedRoot)
  const rootInfo = await lstat(rootPath)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()
    || rootInfo.dev !== requestedRootInfo.dev || rootInfo.ino !== requestedRootInfo.ino) {
    throw new AttachmentCleanupError('The attachment provider root changed identity during canonicalization.')
  }

  const others = plan.otherRefs ?? []
  const targetImages = refsByDigest(plan.targetRefs ?? [], 'image')
  const otherImages = refsByDigest(others, 'image')
  for (const [digest, refs] of targetImages) {
    if (otherImages.has(digest)) {
      report.retainedShared += 1
      continue
    }
    try {
      const ref = refs[0]
      const expected = join('objects', digest.slice(0, 2), digest)
      const provided = attachments.imageHostPath(ref)
      const { path, info } = await canonicalFile(provided, rootPath)
      if (!sameRelativePath(relative(rootPath, path), expected)) {
        throw new AttachmentCleanupError('Image provider path does not match the content-addressed layout.')
      }
      if (info.nlink !== 1) throw new AttachmentCleanupError('Image object has an unexplained hard link.')
      const actual = await digestFile(path)
      if (actual.digest !== digest || actual.bytes !== ref.bytes) throw new AttachmentCleanupError('Image object failed content verification.')
      await unlink(path)
      report.removedImages += 1
    } catch {
      report.retainedUnsafe += refs.length
    }
  }

  const targetFiles = refsByDigest(plan.targetRefs ?? [], 'file')
  const otherFiles = refsByDigest(others, 'file')
  for (const [digest, refs] of targetFiles) {
    try {
      const expectedObjectPath = join('file-objects', digest.slice(0, 2), digest)
      const objectPath = join(rootPath, expectedObjectPath)
      const object = await canonicalFile(objectPath, rootPath)
      if (!sameRelativePath(relative(rootPath, object.path), expectedObjectPath)) {
        throw new AttachmentCleanupError('File provider object path does not match the content-addressed layout.')
      }
      const actual = await digestFile(object.path)
      if (actual.digest !== digest) throw new AttachmentCleanupError('File object failed content verification.')
      const firstAlias = attachments.fileHostPath(refs[0])
      const requestedAliasDir = dirname(resolve(firstAlias))
      const aliasDir = await realpath(requestedAliasDir)
      const expectedDir = join('files', digest.slice(0, 2), digest)
      if (!sameRelativePath(relative(rootPath, aliasDir), expectedDir)) {
        throw new AttachmentCleanupError('File provider path does not match the content-addressed layout.')
      }
      const dirInfo = await lstat(aliasDir)
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        throw new AttachmentCleanupError('File alias directory is not a real directory.')
      }
      const names = await readdir(aliasDir)
      const aliases = []
      for (const name of names) {
        const candidate = join(aliasDir, name)
        const info = await lstat(candidate)
        if (info.isSymbolicLink() || !info.isFile()) throw new AttachmentCleanupError('File alias directory contains an unexpected entry.')
        if (info.dev === object.info.dev && info.ino === object.info.ino) aliases.push(name)
      }
      if (object.info.nlink !== aliases.length + 1) {
        throw new AttachmentCleanupError('File object hard-link count does not match provider aliases.')
      }

      const sharedNames = new Set((otherFiles.get(digest) ?? []).map(ref => ref.name))
      const targetNames = new Set(refs.map(ref => ref.name))
      if (otherFiles.has(digest)) report.retainedShared += 1
      let removedAliases = 0
      for (const name of targetNames) {
        if (sharedNames.has(name)) continue
        const ref = refs.find(item => item.name === name)
        const aliasPath = attachments.fileHostPath(ref)
        const path = join(aliasDir, name)
        const alias = await canonicalFile(aliasPath, rootPath)
        if (!sameRelativePath(relative(rootPath, alias.path), join(expectedDir, name))) {
          throw new AttachmentCleanupError('File provider returned an unexpected alias path.')
        }
        if (alias.info.dev !== object.info.dev || alias.info.ino !== object.info.ino) {
          throw new AttachmentCleanupError('File alias no longer identifies its canonical object.')
        }
        await unlink(path)
        removedAliases += 1
        report.removedFiles += 1
      }

      if (!otherFiles.has(digest) && removedAliases > 0) {
        const remaining = await lstat(objectPath)
        if (remaining.nlink === 1) await unlink(objectPath)
        else report.retainedUnsafe += 1
      }
    } catch {
      report.retainedUnsafe += refs.length
    }
  }
  return report
}
