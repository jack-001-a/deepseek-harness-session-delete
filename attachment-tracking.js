/**
 * Session-aware upload and workspace-file ownership tracking.
 *
 * This module records provenance only; it does not infer ownership from a
 * path or delete a file. Physical cleanup remains a separate transaction.
 */
import { isAbsolute } from 'node:path'
import { AttachmentCleanupError } from './attachment-reference-inventory.js'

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
