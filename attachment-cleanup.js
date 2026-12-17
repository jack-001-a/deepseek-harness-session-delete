/**
 * Reference-aware cleanup for the shipped local Harness attachment provider.
 * This module deletes only content-addressed attachments attributable to one
 * Session; it never scans or removes arbitrary workspace paths.
 */
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const DIGEST = /^sha256:([a-f0-9]{64})$/u
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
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


export class AttachmentCleanupError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'AttachmentCleanupError'
    this.code = 'session-delete/files-unsupported'
    this.details = details
  }
}

/** Walk JSON event values without trusting their nesting or object identity. */
export function collectAttachmentReferences(values) {
  const refs = new Map()
  const seen = new WeakSet()
  const stack = [{ value: values, depth: 0 }]
  let visited = 0
  while (stack.length > 0) {
    const { value, depth } = stack.pop()
    if (value === null || typeof value !== 'object') continue
    if (seen.has(value)) continue
    seen.add(value)
    visited += 1
    if (visited > 2_000_000 || depth > 128) {
      throw new AttachmentCleanupError('The Session attachment inventory exceeds the safe scan limit.')
    }

    const digest = typeof value.attachmentId === 'string' ? DIGEST.exec(value.attachmentId)?.[1] : undefined
    if (digest !== undefined && Number.isSafeInteger(value.bytes) && value.bytes >= 0) {
      if (typeof value.mediaType === 'string' && IMAGE_TYPES.has(value.mediaType)
        && Number.isSafeInteger(value.width) && value.width > 0
        && Number.isSafeInteger(value.height) && value.height > 0) {
        const ref = {
          kind: 'image',
          attachmentId: value.attachmentId,
          mediaType: value.mediaType,
          bytes: value.bytes,
          width: value.width,
          height: value.height,
          ...(typeof value.name === 'string' ? { name: value.name } : {}),
        }
        refs.set('image:' + digest, ref)
      } else if (typeof value.name === 'string' && value.name.length > 0) {
        const ref = { kind: 'file', attachmentId: value.attachmentId, name: value.name, bytes: value.bytes }
        refs.set('file:' + digest + ':' + value.name, ref)
      }
    }

    for (const key of Object.keys(value)) {
      let child
      try { child = value[key] } catch { continue }
      if (child !== null && typeof child === 'object') stack.push({ value: child, depth: depth + 1 })
    }
  }
  return [...refs.values()]
}

/** Capture completed uploads, including staged receipts not yet appended to the Session log. */
export function installFileUploadTracking(fileUploads, logger) {
  const owner = fileUploads?.[Symbol.for('cordis.original')] ?? fileUploads
  const tracker = {
    refs: new Map(),
    pending: new Map(),
    installed: 0,
    refsFor(sessionId) {
      return [...(this.refs.get(sessionId) ?? [])]
    },
    pendingFor(sessionId) {
      return this.pending.get(sessionId) ?? 0
    },
  }
  const methods = [
    ['upload', args => args[0]?.id],
    ['uploadStream', args => args[0]?.sessionId],
    ['uploadImageStream', args => args[0]?.sessionId],
  ]
  for (const [name, getSessionId] of methods) {
    let original
    try { original = owner?.[name] } catch { original = undefined }
    if (typeof original !== 'function') continue
    const wrapped = function (...args) {
      let sessionId
      try { sessionId = getSessionId(args) } catch { sessionId = undefined }
      if (typeof sessionId !== 'string' || sessionId.length === 0) return original.apply(this, args)
      tracker.pending.set(sessionId, tracker.pendingFor(sessionId) + 1)
      let result
      try {
        result = original.apply(this, args)
      } catch (error) {
        tracker.pending.set(sessionId, Math.max(0, tracker.pendingFor(sessionId) - 1))
        throw error
      }
      return Promise.resolve(result).then((value) => {
        const refs = tracker.refs.get(sessionId) ?? []
        if (value?.file) refs.push({ kind: 'file', ...value.file })
        if (value?.image) refs.push({ kind: 'image', ...value.image })
        if (refs.length > 0) tracker.refs.set(sessionId, refs)
        return value
      }).finally(() => {
        const remaining = Math.max(0, tracker.pendingFor(sessionId) - 1)
        if (remaining === 0) tracker.pending.delete(sessionId)
        else tracker.pending.set(sessionId, remaining)
      })
    }
    try {
      // Remote decorators attach dispatch metadata to the original function.
      // Preserve every non-intrinsic own descriptor on the wrapper so the
      // Typert Gateway still recognizes the method after interception.
      for (const key of Reflect.ownKeys(original)) {
        if (key === 'name' || key === 'length' || key === 'arguments' || key === 'caller' || key === 'prototype') continue
        const descriptor = Object.getOwnPropertyDescriptor(original, key)
        if (descriptor !== undefined) Object.defineProperty(wrapped, key, descriptor)
      }
      Object.defineProperty(owner, name, {
        configurable: true,
        writable: true,
        value: wrapped,
      })
      // Cordis service proxies can bind methods on property reads, so reference
      // equality is not a reliable check. A successful defineProperty installs
      // the interceptor on the owner service.
      tracker.installed += 1
    } catch (error) {
      logger?.warn?.('sessionDelete: could not track ' + name + ' uploads; file cleanup will be unavailable: ' + String(error))
    }
  }
  return tracker
}

/**
 * Track files created or updated through Harness's session-scoped FileSystem
 * tools. Only a FileSystem create operation establishes ownership; editing an
 * existing untracked path never makes it eligible for deletion.
 */
export function installFileSystemTracking(fileSystem, logger, ownerContext) {
  const owner = fileSystem?.[Symbol.for('cordis.original')] ?? fileSystem
  const tracker = {
    records: new Map(),
    installed: 0,
    observing: false,
    filesFor(sessionId) {
      return [...this.records.values()]
        .filter(record => record.owners.has(sessionId))
        .map(record => ({
          ...record,
          owners: [...record.owners],
          policy: { ...record.policy },
        }))
    },
    forget(targetKey) {
      this.records.delete(targetKey)
    },
    async recordWrite(target, policy, outcome, allowCreate) {
      const sessionId = policy?.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0
        || typeof target?.targetKey !== 'string' || typeof target?.displayPath !== 'string'
        || typeof outcome?.version !== 'string') return
      const key = target.targetKey
      const previous = this.records.get(key)
      if (previous === undefined && !(allowCreate && outcome.operation === 'create')) return

      // Only accept targets that the same execution policy placed beneath its
      // workspace or one of its explicitly granted writable roots.
      const roots = [policy.workspaceRoot, ...(Array.isArray(policy.additionalWritableRoots) ? policy.additionalWritableRoots : [])]
        .filter(root => typeof root === 'string' && isAbsolute(root))
      let rootPath
      for (const candidate of roots) {
        try {
          const rootTarget = await fileSystem.resolve(candidate)
          if (fileSystem.contains(rootTarget, target)) {
            rootPath = candidate
            break
          }
        } catch {
          // An absent or unresolvable writable root is not a deletion grant.
        }
      }
      if (rootPath === undefined) return

      const savedPolicy = {
        mode: policy.mode,
        workspaceRoot: policy.workspaceRoot,
        ...(Array.isArray(policy.additionalWritableRoots)
          ? { additionalWritableRoots: [...policy.additionalWritableRoots] }
          : {}),
        sessionId,
      }
      if (previous === undefined) {
        this.records.set(key, {
          key,
          target,
          path: target.displayPath,
          creator: sessionId,
          owners: new Set([sessionId]),
          version: outcome.version,
          policy: savedPolicy,
          rootPath,
        })
      } else {
        previous.owners.add(sessionId)
        previous.target = target
        previous.path = target.displayPath
        previous.version = outcome.version
        previous.policy = savedPolicy
        previous.rootPath = rootPath
      }
    },
    async recordMove(source, destination, policy, outcome) {
      const sourceKey = source?.targetKey
      const destinationKey = destination?.targetKey
      if (typeof destinationKey !== 'string' || typeof destination?.displayPath !== 'string'
        || typeof outcome?.destination?.version !== 'string') return
      const sourceRecord = typeof sourceKey === 'string' ? this.records.get(sourceKey) : undefined
      const destinationRecord = this.records.get(destinationKey)
      const effectivePolicy = policy ?? sourceRecord?.policy ?? destinationRecord?.policy
      const sessionId = effectivePolicy?.sessionId

      // Replacing an existing destination is a write to that destination, not
      // creation of a chat-owned file. Preserve any existing ownership record
      // and mark the writing Session as another owner; never import ownership
      // from an untracked source into a pre-existing user file.
      if (outcome.destination.operation !== 'create') {
        if (destinationRecord !== undefined) {
          await this.recordWrite(destination, effectivePolicy, outcome.destination, false)
        }
        if (sourceRecord !== undefined && outcome.sourceDeleted === true) {
          this.records.delete(sourceKey)
        }
        return
      }

      // A move from an untracked source is not proof that the destination was
      // created by this chat; it may be moving arbitrary user-owned content.
      if (sourceRecord === undefined) return
      const roots = [
        effectivePolicy?.workspaceRoot,
        ...(Array.isArray(effectivePolicy?.additionalWritableRoots) ? effectivePolicy.additionalWritableRoots : []),
      ].filter(root => typeof root === 'string' && isAbsolute(root))
      let rootPath
      for (const candidate of roots) {
        try {
          const rootTarget = await fileSystem.resolve(candidate)
          if (fileSystem.contains(rootTarget, destination)) {
            rootPath = candidate
            break
          }
        } catch {
          // A moved file outside a currently granted root is no longer eligible.
        }
      }
      if (rootPath === undefined) {
        if (outcome.sourceDeleted === true) this.records.delete(sourceKey)
        return
      }
      const owners = new Set(sourceRecord.owners)
      if (typeof sessionId === 'string' && sessionId.length > 0) owners.add(sessionId)
      const movedPolicy = {
        mode: effectivePolicy.mode,
        workspaceRoot: effectivePolicy.workspaceRoot,
        ...(Array.isArray(effectivePolicy.additionalWritableRoots)
          ? { additionalWritableRoots: [...effectivePolicy.additionalWritableRoots] }
          : {}),
        ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
      }
      const moved = {
        ...sourceRecord,
        key: destinationKey,
        target: destination,
        path: destination.displayPath,
        owners,
        version: outcome.destination.version,
        policy: movedPolicy,
        rootPath,
      }
      this.records.set(destinationKey, moved)
      if (outcome.sourceDeleted === true) this.records.delete(sourceKey)
    },
  }

  const wrap = (name, handler) => {
    let original
    try { original = owner?.[name] } catch { original = undefined }
    if (typeof original !== 'function') return
    const wrapped = function (...args) {
      let result
      try { result = original.apply(this, args) } catch (error) { throw error }
      return Promise.resolve(result).then(async outcome => {
        await handler(args, outcome)
        return outcome
      })
    }
    try {
      for (const key of Reflect.ownKeys(original)) {
        if (key === 'name' || key === 'length' || key === 'arguments' || key === 'caller' || key === 'prototype') continue
        const descriptor = Object.getOwnPropertyDescriptor(original, key)
        if (descriptor !== undefined) Object.defineProperty(wrapped, key, descriptor)
      }
      Object.defineProperty(owner, name, {
        configurable: true,
        writable: true,
        value: wrapped,
      })
      tracker.installed += 1
    } catch (error) {
      logger?.warn?.('sessionDelete: could not track workspace file operation ' + name + ': ' + String(error))
    }
  }

  // Harness emits this public Host event after successful reads and
  // mutations performed by first-party FileSystem tools. It carries the
  // ToolExecution actor, whose agent.session identifies the reading Session.
  // The listener is synchronous by the Harness event contract.
  try {
    if (typeof ownerContext?.on === 'function') {
      ownerContext.on('fs/observed', (target, observation, actor) => {
        const sessionId = actor?.agent?.session?.id ?? actor?.session?.id
        if (typeof sessionId !== 'string' || typeof target?.targetKey !== 'string') return
        const record = tracker.records.get(target.targetKey)
        if (record === undefined) return
        if (observation?.kind === 'absent') {
          tracker.forget(target.targetKey)
          return
        }
        if (observation?.kind !== 'present') return
        record.owners.add(sessionId)
        if (typeof observation.version === 'string') record.version = observation.version
      })
      tracker.observing = true
    }
  } catch (error) {
    logger?.warn?.('sessionDelete: could not observe Host filesystem reads; workspace file deletion will be unavailable: ' + String(error))
  }

  for (const name of ['writeText', 'writeBytes']) {
    wrap(name, async (args, outcome) => tracker.recordWrite(args[0], args[4], outcome, true))
  }
  for (const name of ['editText', 'patchText']) {
    wrap(name, async (args, outcome) => tracker.recordWrite(args[0], args[4], outcome, false))
  }
  wrap('deleteFile', async (args) => {
    const targetKey = args[0]?.targetKey
    if (typeof targetKey === 'string') tracker.forget(targetKey)
  })
  wrap('moveFile', async (args, outcome) => {
    await tracker.recordMove(args[0], args[1], args[4], outcome)
  })
  return tracker
}

/** Delete only files created by this Session and not subsequently used by another tracked Session. */
export async function executeWorkspaceFileCleanup(sessionId, tracker, fileSystem) {
  const report = { removedWorkspaceFiles: 0, retainedSharedWorkspaceFiles: 0, retainedUnsafeWorkspaceFiles: 0 }
  if (!tracker || typeof fileSystem?.resolve !== 'function'
    || typeof fileSystem?.contains !== 'function'
    || typeof fileSystem?.deleteFile !== 'function') return report

  for (const record of tracker.filesFor(sessionId)) {
    if (record.creator !== sessionId) continue
    if (record.owners.some(owner => owner !== sessionId)) {
      report.retainedSharedWorkspaceFiles += 1
      continue
    }
    try {
      const root = await fileSystem.resolve(record.rootPath)
      if (!fileSystem.contains(root, record.target)) {
        throw new AttachmentCleanupError('A tracked workspace file is no longer inside its recorded writable root.')
      }
      const current = await fileSystem.stat(record.target)
      if (current === undefined) {
        tracker.forget(record.key)
        continue
      }
      if (current.version !== record.version) {
        throw new AttachmentCleanupError('A tracked workspace file changed after its last Session-owned write.')
      }
      await fileSystem.deleteFile(
        record.target,
        { version: record.version },
        undefined,
        record.policy,
      )
      tracker.forget(record.key)
      report.removedWorkspaceFiles += 1
    } catch {
      // Stale, moved, shared, or provider-rejected paths remain untouched.
      report.retainedUnsafeWorkspaceFiles += 1
    }
  }
  return report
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
    const digest = DIGEST.exec(ref.attachmentId)?.[1]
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
      report.retainedShared += refs.length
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
      let removedAliases = 0
      for (const name of targetNames) {
        if (sharedNames.has(name)) {
          report.retainedShared += 1
          continue
        }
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

      if (otherFiles.has(digest)) {
        report.retainedShared += (otherFiles.get(digest) ?? []).length
      } else if (removedAliases > 0) {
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
