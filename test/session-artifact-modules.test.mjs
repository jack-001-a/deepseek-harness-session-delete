import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionArtifactMethods } from '../session-artifacts.js'

test('the artifact facade preserves both locator and filesystem mutation methods', () => {
  const methods = createSessionArtifactMethods({})

  for (const name of [
    'resolveArtifact',
    'storeRoot',
    'hasVerifiableStoreRoot',
    'trashRoot',
    'resolveTrashRoot',
    'removeStoredLog',
    'removeWithRetries',
    'artifactsMatch',
    'moveToTrash',
    'createTrashEntry',
    'nextStamp',
    'moveArtifact',
    'removeArtifact',
    'pathExists',
  ]) {
    assert.equal(typeof methods[name], 'function', name)
  }
})
