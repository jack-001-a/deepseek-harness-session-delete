import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  collectAttachmentReferences,
  executeAttachmentCleanup,
  installFileUploadTracking,
  installFileSystemTracking,
  executeWorkspaceFileCleanup,
  prepareAttachmentCleanup,
  releaseAttachmentCleanupPlan,
} from '../attachment-cleanup.js'

function reference(kind, data, name = 'report.txt') {
  const bytes = Buffer.from(data)
  const digest = createHash('sha256').update(bytes).digest('hex')
  return kind === 'image'
    ? {
        attachmentId: 'sha256:' + digest,
        mediaType: 'image/png',
        bytes: bytes.byteLength,
        width: 2,
        height: 2,
        __testPayload: data,
      }
    : {
        attachmentId: 'sha256:' + digest,
        name,
        bytes: bytes.byteLength,
        __testPayload: data,
      }
}

async function createLocalProvider(base, refs) {
  const root = join(base, 'attachments', 'v1')
  const imagePaths = new Map()
  const filePaths = new Map()
  for (const ref of refs) {
    const digest = ref.attachmentId.slice(7)
    const data = Buffer.from(await readFile(join(base, 'payload-' + digest)))
    if ('mediaType' in ref) {
      const path = join(root, 'objects', digest.slice(0, 2), digest)
      await mkdir(join(root, 'objects', digest.slice(0, 2)), { recursive: true })
      await writeFile(path, data)
      imagePaths.set(ref.attachmentId, path)
    } else {
      const objectPath = join(root, 'file-objects', digest.slice(0, 2), digest)
      const aliasDir = join(root, 'files', digest.slice(0, 2), digest)
      await mkdir(join(root, 'file-objects', digest.slice(0, 2)), { recursive: true })
      await mkdir(aliasDir, { recursive: true })
      try { await stat(objectPath) } catch { await writeFile(objectPath, data) }
      const aliasPath = join(aliasDir, ref.name)
      await link(objectPath, aliasPath)
      filePaths.set(ref.attachmentId + ':' + ref.name, aliasPath)
    }
  }
  return {
    root,
    imageHostPath(ref) {
      const path = imagePaths.get(ref.attachmentId)
      if (path === undefined) throw new Error('unknown image reference')
      return path
    },
    fileHostPath(ref) {
      const path = filePaths.get(ref.attachmentId + ':' + ref.name)
      if (path === undefined) throw new Error('unknown file reference')
      return path
    },
  }
}

async function makeFixture(t, targetRefs, otherRefs = []) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-attachment-cleanup-'))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  for (const ref of [...targetRefs, ...otherRefs]) {
    const digest = ref.attachmentId.slice(7)
    await writeFile(join(base, 'payload-' + digest), Buffer.from(ref.__testPayload))
  }
  const attachmentRefs = [...new Map([...targetRefs, ...otherRefs].map(ref => [ref.attachmentId + ':' + (ref.name ?? ''), ref])).values()]
  const attachments = await createLocalProvider(base, attachmentRefs)
  const targetEvents = [{ type: 'user/message', data: { content: targetRefs.map(ref => ({ type: ref.kind, attachment: ref })) } }]
  const otherEvents = [{ type: 'user/message', data: { content: otherRefs.map(ref => ({ type: ref.kind, attachment: ref })) } }]
  const session = {
    id: 'target',
    async readEvents(from = 0, to = Number.MAX_SAFE_INTEGER) {
      return targetEvents.slice(from, to)
    },
  }
  const persistence = {
    async flush() {},
    async list() {
      return [{ header: { id: 'target' } }, { header: { id: 'other' } }]
    },
    async open(id, access) {
      assert.equal(id, 'other')
      assert.equal(access, 'write')
      let closed = false
      return {
        async read(offset = 0, length = Number.MAX_SAFE_INTEGER) {
          assert.equal(closed, false)
          return { events: otherEvents.slice(offset, offset + length) }
        },
        async close() { closed = true },
        get closed() { return closed },
      }
    },
  }
  return { base, attachments, session, persistence }
}

test('collects image and file attachment references from nested session events', () => {
  const image = reference('image', 'image-bytes')
  const file = reference('file', 'file-bytes', 'output.txt')
  const refs = collectAttachmentReferences([{ data: { content: [{ attachment: image }, { attachment: file }] } }])
  assert.deepEqual(refs.map(ref => ref.kind).sort(), ['file', 'image'])
  assert.equal(refs[0].attachmentId.startsWith('sha256:'), true)
})

test('physically deletes an unshared uploaded file and image after verifying their content', async (t) => {
  const image = reference('image', 'image-payload')
  const file = reference('file', 'file-payload', 'output.txt')
  const fixture = await makeFixture(t, [
    { kind: 'image', ...image },
    { kind: 'file', ...file },
  ])
  const plan = await prepareAttachmentCleanup({
    sessionId: 'target',
    session: fixture.session,
    persistence: fixture.persistence,
    agents: { get: () => undefined },
  })
  try {
    const report = await executeAttachmentCleanup(plan, fixture.attachments)
    assert.deepEqual(report, {
      removedImages: 1,
      removedFiles: 1,
      retainedShared: 0,
      retainedUnsafe: 0,
    })
    await assert.rejects(lstat(fixture.attachments.imageHostPath(image)), error => error.code === 'ENOENT')
    await assert.rejects(lstat(fixture.attachments.fileHostPath(file)), error => error.code === 'ENOENT')
    await assert.rejects(
      lstat(join(fixture.attachments.root, 'file-objects', file.attachmentId.slice(7, 9), file.attachmentId.slice(7))),
      error => error.code === 'ENOENT',
    )
  } finally {
    await releaseAttachmentCleanupPlan(plan)
  }
})

test('removes only the target file alias and retains shared canonical bytes', async (t) => {
  const target = reference('file', 'same-bytes', 'target-name.txt')
  const other = reference('file', 'same-bytes', 'other-name.txt')
  const fixture = await makeFixture(t, [{ kind: 'file', ...target }], [{ kind: 'file', ...other }])
  const plan = await prepareAttachmentCleanup({
    sessionId: 'target',
    session: fixture.session,
    persistence: fixture.persistence,
    agents: { get: () => undefined },
  })
  try {
    const report = await executeAttachmentCleanup(plan, fixture.attachments)
    assert.equal(report.removedFiles, 1)
    assert.equal(report.retainedShared, 1)
    assert.equal(report.retainedUnsafe, 0)
    await assert.rejects(lstat(fixture.attachments.fileHostPath(target)), error => error.code === 'ENOENT')
    assert.equal(await readFile(fixture.attachments.fileHostPath(other), 'utf8'), 'same-bytes')
  } finally {
    await releaseAttachmentCleanupPlan(plan)
  }
})

test('does not remove attachments when another Session has a live Agent', async (t) => {
  const file = reference('file', 'file-payload', 'output.txt')
  const fixture = await makeFixture(t, [{ kind: 'file', ...file }])
  await assert.rejects(
    prepareAttachmentCleanup({
      sessionId: 'target',
      session: fixture.session,
      persistence: fixture.persistence,
      agents: { get: id => id === 'other' ? {} : undefined },
    }),
    /Another chat .* is active/,
  )
  assert.equal((await stat(fixture.attachments.fileHostPath(file))).isFile(), true)
})

test('tracks completed uploads and refuses cleanup while one upload is pending', async () => {
  const file = reference('file', 'file-bytes')
  const image = reference('image', 'image-bytes')
  let finishPending
  const uploads = {
    async upload(agent) { return { receiptId: 'r1', file } },
    async uploadStream({ sessionId }) {
      if (sessionId === 'session-b') {
        return new Promise(resolve => { finishPending = () => resolve({ receiptId: 'pending', file }) })
      }
      return { receiptId: 'r2', file: { ...file, name: sessionId + '.txt' } }
    },
    async uploadImageStream({ sessionId }) { return { receiptId: 'r3', image } },
  }
  const tracker = installFileUploadTracking(uploads, { warn() {} })
  assert.equal(tracker.installed, 3)
  await uploads.upload({ id: 'session-a' }, {})
  await uploads.uploadStream({ sessionId: 'session-a' })
  await uploads.uploadImageStream({ sessionId: 'session-a' })
  assert.equal(tracker.pendingFor('session-a'), 0)
  assert.equal(tracker.refsFor('session-a').length, 3)

  const pending = uploads.uploadStream({ sessionId: 'session-b' })
  assert.equal(tracker.pendingFor('session-b'), 1)
  finishPending()
  await pending
  assert.equal(tracker.pendingFor('session-b'), 0)
  assert.equal(tracker.refsFor('session-b').length, 1)
})


test('deletes only workspace files created by this Session through Harness file tools', async () => {
  const target = { targetKey: 'file-key', displayPath: '/workspace/generated/report.md' }
  const deleted = []
  const fileSystem = {
    async resolve(path) { return { targetKey: 'root:' + path, displayPath: path } },
    contains(root, candidate) { return candidate.displayPath.startsWith(root.displayPath + '/') },
    async stat() { return { type: 'file', version: 'v1' } },
    async writeText() { return { operation: 'create', version: 'v1', before: null, after: 'report' } },
    async writeBytes() { return { operation: 'create', version: 'v1', before: null, after: new Uint8Array() } },
    async editText() { return { version: 'v1', before: 'old', after: 'new' } },
    async patchText() { return { version: 'v1', before: 'old', after: 'new' } },
    async deleteFile(file, expected, signal, policy) {
      deleted.push({ file, expected, signal, policy })
      return { before: 'report' }
    },
    async moveFile() { return { sourceBefore: null, destination: { operation: 'create', version: 'v1' }, sourceDeleted: true } },
  }
  const tracker = installFileSystemTracking(fileSystem, { warn() {} })
  assert.equal(tracker.installed, 6)
  const policy = { mode: 'workspace-write', workspaceRoot: '/workspace', sessionId: 'target' }
  await fileSystem.writeText(target, 'report', undefined, undefined, policy)
  assert.equal(tracker.filesFor('target').length, 1)

  const report = await executeWorkspaceFileCleanup('target', tracker, fileSystem)
  assert.deepEqual(report, {
    removedWorkspaceFiles: 1,
    retainedSharedWorkspaceFiles: 0,
    retainedUnsafeWorkspaceFiles: 0,
  })
  assert.equal(deleted.length, 1)
  assert.equal(deleted[0].file, target)
  assert.deepEqual(deleted[0].expected, { version: 'v1' })
  assert.equal(deleted[0].policy.sessionId, 'target')
  assert.equal(tracker.filesFor('target').length, 0)
})

test('retains a workspace file created by this Session but subsequently written by another Session', async () => {
  const target = { targetKey: 'shared-file-key', displayPath: '/workspace/shared.md' }
  let writes = 0
  let deletes = 0
  const fileSystem = {
    async resolve(path) { return { targetKey: 'root:' + path, displayPath: path } },
    contains(root, candidate) { return candidate.displayPath.startsWith(root.displayPath + '/') },
    async stat() { return { type: 'file', version: 'v2' } },
    async writeText() {
      writes += 1
      return { operation: writes === 1 ? 'create' : 'update', version: writes === 1 ? 'v1' : 'v2', before: null, after: 'x' }
    },
    async writeBytes() { return { operation: 'create', version: 'v1' } },
    async editText() { return { version: 'v1' } },
    async patchText() { return { version: 'v1' } },
    async deleteFile() { deletes += 1; return { before: null } },
    async moveFile() { return { sourceDeleted: false } },
  }
  const tracker = installFileSystemTracking(fileSystem, { warn() {} })
  await fileSystem.writeText(target, 'one', undefined, undefined, {
    mode: 'workspace-write', workspaceRoot: '/workspace', sessionId: 'target',
  })
  await fileSystem.writeText(target, 'two', undefined, undefined, {
    mode: 'workspace-write', workspaceRoot: '/workspace', sessionId: 'other',
  })

  assert.deepEqual(tracker.filesFor('target')[0].owners.sort(), ['other', 'target'])
  const report = await executeWorkspaceFileCleanup('target', tracker, fileSystem)
  assert.equal(report.removedWorkspaceFiles, 0)
  assert.equal(report.retainedSharedWorkspaceFiles, 1)
  assert.equal(deletes, 0)
})

test('does not claim an existing user workspace file from an update-only write', async () => {
  const target = { targetKey: 'existing-file-key', displayPath: '/workspace/user-notes.md' }
  const fileSystem = {
    async resolve(path) { return { targetKey: 'root:' + path, displayPath: path } },
    contains(root, candidate) { return candidate.displayPath.startsWith(root.displayPath + '/') },
    async writeText() { return { operation: 'update', version: 'v2', before: 'user data', after: 'edited' } },
    async writeBytes() { return { operation: 'create', version: 'v1' } },
    async editText() { return { version: 'v1' } },
    async patchText() { return { version: 'v1' } },
    async deleteFile() { throw new Error('must not delete pre-existing user files') },
    async moveFile() { return { sourceDeleted: false } },
  }
  const tracker = installFileSystemTracking(fileSystem, { warn() {} })
  await fileSystem.writeText(target, 'edited', undefined, undefined, {
    mode: 'workspace-write', workspaceRoot: '/workspace', sessionId: 'target',
  })
  assert.equal(tracker.filesFor('target').length, 0)
  const report = await executeWorkspaceFileCleanup('target', tracker, fileSystem)
  assert.equal(report.removedWorkspaceFiles, 0)
})


test('retains an attachment uploaded by another Session even before its event is appended', async (t) => {
  const image = reference('image', 'staged-shared-image')
  const fixture = await makeFixture(t, [{ kind: 'image', ...image }])
  const tracker = {
    pendingFor: () => 0,
    refsFor: id => id === 'other' ? [{ kind: 'image', ...image }] : [],
  }
  const plan = await prepareAttachmentCleanup({
    sessionId: 'target',
    session: fixture.session,
    persistence: fixture.persistence,
    agents: { get: () => undefined },
    tracker,
  })
  try {
    assert.equal(plan.otherRefs.length, 1)
    const report = await executeAttachmentCleanup(plan, fixture.attachments)
    assert.equal(report.removedImages, 0)
    assert.equal(report.retainedShared, 1)
    assert.equal((await stat(fixture.attachments.imageHostPath(image))).isFile(), true)
  } finally {
    await releaseAttachmentCleanupPlan(plan)
  }
})

test('refuses file cleanup while another Session has a staged upload in progress', async (t) => {
  const image = reference('image', 'pending-other-upload')
  const fixture = await makeFixture(t, [{ kind: 'image', ...image }])
  const tracker = {
    pendingFor: id => id === 'other' ? 1 : 0,
    refsFor: () => [],
  }
  await assert.rejects(
    prepareAttachmentCleanup({
      sessionId: 'target',
      session: fixture.session,
      persistence: fixture.persistence,
      agents: { get: () => undefined },
      tracker,
    }),
    /Another chat has a file upload in progress/,
  )
  assert.equal((await stat(fixture.attachments.imageHostPath(image))).isFile(), true)
})

test('does not claim an existing user destination when moving an untracked file', async () => {
  const source = { targetKey: 'untracked-source', displayPath: '/workspace/user-source.txt' }
  const destination = { targetKey: 'user-destination', displayPath: '/workspace/user-destination.txt' }
  const fs = {
    async resolve(path) { return { targetKey: 'root:' + path, displayPath: path } },
    contains(root, child) { return child.displayPath.startsWith(root.displayPath + '/') },
    async writeText() { return { operation: 'create', version: 'v1', before: null, after: 'data' } },
    async writeBytes() { return { operation: 'create', version: 'v1' } },
    async editText() { return { version: 'v2' } },
    async patchText() { return { version: 'v2' } },
    async deleteFile() { return { before: null } },
    async moveFile() { return { destination: { operation: 'update', version: 'v2' }, sourceDeleted: true } },
  }
  const tracker = installFileSystemTracking(fs, { warn() {} })
  await fs.moveFile(source, destination, {}, undefined, {
    mode: 'workspace-write',
    workspaceRoot: '/workspace',
    sessionId: 'target',
  })
  assert.equal(tracker.filesFor('target').length, 0)
})

test('moving a tracked file into an existing user destination does not claim the destination', async () => {
  const source = { targetKey: 'tracked-source', displayPath: '/workspace/generated.txt' }
  const destination = { targetKey: 'existing-user-file', displayPath: '/workspace/notes.txt' }
  const fs = {
    async resolve(path) { return { targetKey: 'root:' + path, displayPath: path } },
    contains(root, child) { return child.displayPath.startsWith(root.displayPath + '/') },
    async writeText() { return { operation: 'create', version: 'v1', before: null, after: 'generated' } },
    async writeBytes() { return { operation: 'create', version: 'v1' } },
    async editText() { return { version: 'v2' } },
    async patchText() { return { version: 'v2' } },
    async deleteFile() { return { before: null } },
    async moveFile() { return { destination: { operation: 'update', version: 'v2' }, sourceDeleted: true } },
  }
  const tracker = installFileSystemTracking(fs, { warn() {} })
  await fs.writeText(source, 'generated', undefined, undefined, {
    mode: 'workspace-write',
    workspaceRoot: '/workspace',
    sessionId: 'target',
  })
  assert.equal(tracker.filesFor('target').length, 1)
  await fs.moveFile(source, destination, {}, undefined, {
    mode: 'workspace-write',
    workspaceRoot: '/workspace',
    sessionId: 'target',
  })
  assert.equal(tracker.filesFor('target').length, 0)
})


test('takes other Session write ownership before deleting workspace-only files', async (t) => {
  const fixture = await makeFixture(t, [])
  let opened = 0
  let closed = 0
  const originalOpen = fixture.persistence.open
  fixture.persistence.open = async (id, access) => {
    const handle = await originalOpen(id, access)
    opened += 1
    return {
      ...handle,
      async close() {
        closed += 1
        await handle.close()
      },
    }
  }
  const workspaceFileTracker = {
    filesFor: id => id === 'target' ? [{ creator: 'target', key: 'created-file' }] : [],
  }
  const plan = await prepareAttachmentCleanup({
    sessionId: 'target',
    session: fixture.session,
    persistence: fixture.persistence,
    agents: { get: () => undefined },
    workspaceFileTracker,
  })
  assert.equal(opened, 1, 'the other Session is write-locked even without target attachment references')
  assert.equal(closed, 0, 'the handle stays held through the subsequent file deletion')
  await releaseAttachmentCleanupPlan(plan)
  assert.equal(closed, 1)
})

test('blocks workspace-only cleanup when another Session has a live Agent', async (t) => {
  const fixture = await makeFixture(t, [])
  const workspaceFileTracker = {
    filesFor: id => id === 'target' ? [{ creator: 'target', key: 'created-file' }] : [],
  }
  await assert.rejects(
    prepareAttachmentCleanup({
      sessionId: 'target',
      session: fixture.session,
      persistence: fixture.persistence,
      agents: { get: id => id === 'other' ? {} : undefined },
      workspaceFileTracker,
    }),
    /Another chat .* is active/,
  )
})


test('retains a chat-created workspace file after another Session reads it through the Host event', async () => {
  const target = { targetKey: 'read-shared-key', displayPath: '/workspace/generated.md' }
  let observed
  let deletes = 0
  const fs = {
    async resolve(path) { return { targetKey: 'root:' + path, displayPath: path } },
    contains(root, child) { return child.displayPath.startsWith(root.displayPath + '/') },
    async stat() { return { type: 'file', version: 'v1' } },
    async writeText() { return { operation: 'create', version: 'v1', before: null, after: 'generated' } },
    async writeBytes() { return { operation: 'create', version: 'v1' } },
    async editText() { return { version: 'v1' } },
    async patchText() { return { version: 'v1' } },
    async deleteFile() { deletes += 1; return { before: null } },
    async moveFile() { return { sourceDeleted: false } },
  }
  const context = {
    on(event, listener) {
      if (event === 'fs/observed') observed = listener
    },
  }
  const tracker = installFileSystemTracking(fs, { warn() {} }, context)
  assert.equal(tracker.observing, true)
  await fs.writeText(target, 'generated', undefined, undefined, {
    mode: 'workspace-write',
    workspaceRoot: '/workspace',
    sessionId: 'target',
  })
  observed(target, { kind: 'present', version: 'v1' }, {
    agent: { session: { id: 'other' } },
  })

  const report = await executeWorkspaceFileCleanup('target', tracker, fs)
  assert.equal(report.removedWorkspaceFiles, 0)
  assert.equal(report.retainedSharedWorkspaceFiles, 1)
  assert.equal(deletes, 0)
})
