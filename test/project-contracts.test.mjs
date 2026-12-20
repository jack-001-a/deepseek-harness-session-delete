import { test } from 'node:test'
import assert from 'node:assert/strict'

import { readFile } from 'node:fs/promises'
import { isPinnedActionReference } from '../scripts/project-contracts.mjs'

test('accepts a marketplace action pinned to a full commit SHA', () => {
  assert.equal(
    isPinnedActionReference('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'),
    true,
  )
})

test('accepts a directory-qualified action pinned to a full commit SHA', () => {
  assert.equal(
    isPinnedActionReference('github/codeql-action/init@915412ff23e8b7659517e607487dbeae018f2934'),
    true,
  )
})

test('accepts deeply nested action entry points with immutable references', () => {
  assert.equal(
    isPinnedActionReference('org/repo/path/to/action@0123456789abcdef0123456789abcdef01234567'),
    true,
  )
})

test('rejects mutable tags, branches and abbreviated commit hashes', () => {
  for (const reference of [
    'actions/checkout@v4',
    'actions/checkout@main',
    'actions/checkout@0123456789abcdef',
    'actions/checkout@refs/tags/v4',
  ]) {
    assert.equal(isPinnedActionReference(reference), false, reference)
  }
})

test('accepts normalized repository-local action paths', () => {
  assert.equal(isPinnedActionReference('./.github/actions/lint'), true)
  assert.equal(isPinnedActionReference('./.github/workflows/setup/action'), true)
})

test('rejects local action path traversal and non-normalized separators', () => {
  for (const reference of [
    './',
    './../outside',
    './.github/../../outside',
    '.\\.github\\actions\\lint',
    './.github//actions/lint',
    './.github/./actions/lint',
  ]) {
    assert.equal(isPinnedActionReference(reference), false, reference)
  }
})

test('rejects malformed and non-string action references', () => {
  for (const reference of ['', 'not-an-action', 'owner/repo', null, undefined, 42]) {
    assert.equal(isPinnedActionReference(reference), false)
  }
})


test('accepts safe package-relative exports and simple locale patterns', async () => {
  const { isSafePackageExportTarget } = await import('../scripts/project-contracts.mjs')
  for (const target of ['./index.js', './client.js', './locale/*.json', './docs/*/index.js']) {
    assert.equal(isSafePackageExportTarget(target), true, target)
  }
})

test('rejects package export traversal across POSIX and Windows path rules', async () => {
  const { isSafePackageExportTarget } = await import('../scripts/project-contracts.mjs')
  for (const target of [
    '../outside.js',
    './foo/../outside.js',
    './foo/../../outside.js',
    '.\\.github\\private.js',
    './foo\\..\\outside.js',
    'C:\\private\\file.js',
    '/etc/passwd',
    './node_modules/pkg/index.js',
    './locale/%2e%2e/secret.json',
    './locale/%2fsecret.json',
    './locale//en.json',
    './locale/./en.json',
    './locale/**/nested/*.json',
    './locale/en.json?raw',
    './locale/en.json#fragment',
    './locale/en\\0.json',
  ]) {
    assert.equal(isSafePackageExportTarget(target), false, target)
  }
})

test('requires exported files to be covered by the npm files allowlist', async () => {
  const { isPackageExportIncluded } = await import('../scripts/project-contracts.mjs')
  assert.equal(isPackageExportIncluded('./index.js', ['index.js', 'client.js']), true)
  assert.equal(isPackageExportIncluded('./locale/*.json', ['locale/*.json']), true)
  assert.equal(isPackageExportIncluded('./docs/api.md', ['docs/**']), true)
  assert.equal(isPackageExportIncluded('./index.js', ['client.js', 'docs/**']), false)
  assert.equal(isPackageExportIncluded('./private.js', ['docs/**']), false)
  assert.equal(isPackageExportIncluded('../outside.js', ['../**']), false)
})


test('all runtime modules are included in the npm package allowlist', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  for (const file of [
    'index.js',
    'attachment-cleanup.js',
    'attachment-reference-inventory.js',
    'attachment-tracking.js',
    'session-controller-agent-registry.js',
    'session-artifacts.js',
    'session-artifact-locator.js',
    'session-artifact-operations.js',
    'session-workspace-accounting.js',
    'session-lock.js',
    'session-audit.js',
    'session-filesystem.js',
    'session-trash-index.js',
    'session-trash-maintenance.js',
    'session-trash-transactions.js',
    'session-delete-transactions.js',
    'session-capabilities.js',
    'session-agent-lifecycle.js',
    'session-host-metadata.js',
    'client.js',
    'client.delete-dialog.js',
    'client.trash-manager.js',
  ]) {
    assert.ok(manifest.files.includes(file), file + ' must be shipped in the npm archive')
  }
})

test('README compatibility statements match the package runtime contract in both languages', async () => {
  const [manifestText, readme] = await Promise.all([
    readFile(new URL('../package.json', import.meta.url), 'utf8'),
    readFile(new URL('../README.md', import.meta.url), 'utf8'),
  ])
  const manifest = JSON.parse(manifestText)

  assert.equal(manifest.engines.dsh, '>=0.3.0-rc.4 <0.4.0')
  assert.equal(manifest.engines.node, '^24.22.3 || >=26.13.1')
  assert.ok(readme.includes(`engines.dsh: ${manifest.engines.dsh}`))
  assert.ok(readme.includes(`engines.node: ${manifest.engines.node}`))
  assert.match(readme, /DSH 0\.2 and earlier are not\s+supported or tested/)
  assert.match(readme, /不再支持或测试 DSH 0\.2 及更早版本/)
  assert.doesNotMatch(readme, /当前支持范围从 `0\.2\.2-rc\.4` 起/)
})

test('Trash mutation methods live in the extracted Host transaction module', async () => {
  const [host, transactions] = await Promise.all([
    readFile(new URL('../index.js', import.meta.url), 'utf8'),
    readFile(new URL('../session-trash-transactions.js', import.meta.url), 'utf8'),
  ])
  for (const method of [
    'restore',
    'purge',
    'runTrashOperation',
    'discardUnstartedTrashEntry',
    'runRestore',
    'markRestorePending',
    'runPurge',
  ]) {
    assert.ok(transactions.includes('async ' + method + '('), method + ' must be in the transaction module')
    assert.ok(!host.includes('async ' + method + '('), method + ' must not remain in index.js')
  }
  assert.ok(host.includes('createTrashTransactionMethods({'))
  assert.ok(host.includes("method: 'restore'"))
  assert.ok(host.includes("method: 'purge'"))
})

test('Session delete transaction methods live in the extracted Host module', async () => {
  const [host, transactions] = await Promise.all([
    readFile(new URL('../index.js', import.meta.url), 'utf8'),
    readFile(new URL('../session-delete-transactions.js', import.meta.url), 'utf8'),
  ])
  for (const method of ['delete', 'deletePermanently', 'runDelete']) {
    assert.ok(transactions.includes('async ' + method + '('), method + ' must be in the delete transaction module')
    assert.ok(!host.includes('async ' + method + '('), method + ' must not remain in index.js')
  }
  assert.ok(host.includes('createDeleteTransactionMethods({'))
  assert.ok(host.includes("method: 'delete'"))
  assert.ok(host.includes("method: 'deletePermanently'"))
})

test('Session capability methods live in the extracted Host module', async () => {
  const [host, capabilities] = await Promise.all([
    readFile(new URL('../index.js', import.meta.url), 'utf8'),
    readFile(new URL('../session-capabilities.js', import.meta.url), 'utf8'),
  ])
  for (const method of ['prepareFileCleanup', 'canDescribeChatFileCleanup', 'describe']) {
    assert.ok(capabilities.includes('async ' + method + '('), method + ' must be in the capability module')
    assert.ok(!host.includes('async ' + method + '('), method + ' must not remain in index.js')
  }
  assert.ok(host.includes('createSessionCapabilityMethods({'))
  assert.ok(host.includes("method: 'describe'"))
})

test('Host owner binding and live Agent lifecycle methods live in the lifecycle module', async () => {
  const [host, lifecycle] = await Promise.all([
    readFile(new URL('../index.js', import.meta.url), 'utf8'),
    readFile(new URL('../session-agent-lifecycle.js', import.meta.url), 'utf8'),
  ])
  for (const method of ['installAgentHandleTracking', 'installSessionControllerAgentControllerHook', 'captureOwnerServices', 'disposeLiveAgent', 'detachSession']) {
    assert.ok(lifecycle.includes(method + '('), method + ' must be in the lifecycle module')
    if (['disposeLiveAgent', 'detachSession'].includes(method)) {
      assert.ok(!host.includes(' ' + method + '('), method + ' must not remain in index.js')
    }
  }
  assert.ok(host.includes('captureOwnerServices(ctx)'))
  assert.ok(host.includes('createSessionAgentLifecycleMethods({'))
  assert.ok(lifecycle.includes('handle.dispose()'))
  assert.ok(lifecycle.includes('sessionController'))
})


test('Host metadata methods live in the extracted Host module', async () => {
  const [host, metadata] = await Promise.all([
    readFile(new URL('../index.js', import.meta.url), 'utf8'),
    readFile(new URL('../session-host-metadata.js', import.meta.url), 'utf8'),
  ])
  for (const method of [
    'releaseAttachmentOwnersAfterPurge',
    'readRetentionDays',
    'removeProjectionCache',
    'listChildren',
  ]) {
    assert.ok(metadata.includes(method + '('), method + ' must be in the Host metadata module')
    assert.ok(!host.includes('\n  ' + method + '('), method + ' must not remain as a class method in index.js')
  }
  assert.ok(host.includes('createSessionHostMetadataMethods({'))
  assert.ok(host.includes('this.readRetentionDays(config?.retentionDays)'))
  assert.ok(metadata.includes('CACHE_ATTEMPTS = 4'))
  assert.ok(metadata.includes('CHILD_LIMIT = 100'))
})


test('attachment cleanup keeps a stable facade over inventory and tracking modules', async () => {
  const [facade, inventory, tracking] = await Promise.all([
    readFile(new URL('../attachment-cleanup.js', import.meta.url), 'utf8'),
    readFile(new URL('../attachment-reference-inventory.js', import.meta.url), 'utf8'),
    readFile(new URL('../attachment-tracking.js', import.meta.url), 'utf8'),
  ])
  for (const symbol of ['AttachmentCleanupError', 'collectAttachmentReferences']) {
    assert.ok(inventory.includes('export ' + (symbol === 'AttachmentCleanupError' ? 'class ' : 'function ') + symbol))
    assert.ok(facade.includes('export { AttachmentCleanupError, collectAttachmentReferences }'))
  }
  for (const symbol of ['installFileUploadTracking', 'installFileSystemTracking', 'executeWorkspaceFileCleanup']) {
    assert.ok(tracking.includes('export function ' + symbol) || tracking.includes('export async function ' + symbol))
    assert.ok(facade.includes('export { executeWorkspaceFileCleanup, installFileSystemTracking, installFileUploadTracking }'))
  }
  assert.ok(inventory.includes('visited > 2_000_000'))
  assert.ok(inventory.includes('depth > 128'))
  assert.ok(tracking.includes('outcome.version'))
  assert.ok(!facade.includes('export function installFileSystemTracking'))
  assert.ok(!facade.includes('export function installFileUploadTracking'))
})



test('delete confirmation and Trash manager live in separate on-demand Client chunks', async () => {
  const [entry, deleteChunk, trashChunk, manifest] = await Promise.all([
    readFile(new URL('../client.js', import.meta.url), 'utf8'),
    readFile(new URL('../client.delete-dialog.js', import.meta.url), 'utf8'),
    readFile(new URL('../client.trash-manager.js', import.meta.url), 'utf8'),
    readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ])
  const pkg = JSON.parse(manifest)
  assert.ok(entry.includes("'./client.delete-dialog.js'"))
  assert.ok(entry.includes("'./client.trash-manager.js'"))
  assert.ok(entry.includes('require.async(chunk.path)'))
  assert.ok(!entry.includes('function DeleteConfirmForm('))
  assert.ok(!entry.includes('function TrashManagerDialog('))
  assert.ok(deleteChunk.includes("chunk: 'client.delete-dialog.js'"))
  assert.ok(deleteChunk.includes('createDeleteDialogComponent(shared)'))
  assert.ok(deleteChunk.includes('return DeleteConfirmForm'))
  assert.ok(trashChunk.includes("chunk: 'client.trash-manager.js'"))
  assert.ok(trashChunk.includes('createTrashManagerComponent(shared)'))
  assert.ok(trashChunk.includes('return TrashManagerDialog'))
  assert.ok(pkg.files.includes('client.delete-dialog.js'))
  assert.ok(pkg.files.includes('client.trash-manager.js'))
  assert.ok(!pkg.files.includes('client.dialogs.js'))
})
