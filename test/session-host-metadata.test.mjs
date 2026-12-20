import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createSessionHostMetadataMethods } from '../session-host-metadata.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

function createService(ownerServices = {}, options = {}) {
  const methods = createSessionHostMetadataMethods({
    optionalService: (context, name) => context?.[name],
    delay: async () => {},
    ...options,
  })
  return Object.assign({ [OWNER_SERVICES]: ownerServices }, methods)
}

test('bounds retention values and warns when the configured window exceeds the cap', () => {
  const warnings = []
  const service = createService({ logger: { warn: message => warnings.push(message) } })

  for (const value of [undefined, null, '7', -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(service.readRetentionDays(value), 7)
  }
  assert.equal(service.readRetentionDays(2.9), 2)
  assert.equal(service.readRetentionDays(3650), 3650)
  assert.equal(service.readRetentionDays(9000), 3650)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /maximum of 3650/)
})

test('projection cleanup is a no-op when the optional storage domain is unavailable', async () => {
  const service = createService({})
  assert.equal(await service.removeProjectionCache('session-a'), true)
})

test('projection cleanup retries a late checkpoint and confirms the row is gone', async () => {
  let present = true
  let reads = 0
  let deletes = 0
  const delays = []
  const table = {
    get() {
      reads += 1
      return present ? { id: 'session-a' } : undefined
    },
    async delete() {
      deletes += 1
      // Model a late Session checkpoint recreating the row once.
      if (deletes === 1) present = true
      else present = false
    },
  }
  const service = createService({
    storageDomain: {
      get(name) {
        assert.equal(name, 'session_projcache')
        return { table(name) { assert.equal(name, 'sessions'); return table } }
      },
    },
  }, { delay: async ms => delays.push(ms) })

  assert.equal(await service.removeProjectionCache('session-a'), true)
  assert.equal(deletes, 2)
  assert.ok(reads >= 3)
  assert.deepEqual(delays, [60, 60])
})

test('projection cleanup reports a row that survives the bounded retry budget', async () => {
  let deletes = 0
  const warnings = []
  const service = createService({
    logger: { warn: message => warnings.push(message) },
    storageDomain: {
      get() {
        return { table() { return {
          get() { return { id: 'session-a' } },
          async delete() { deletes += 1 },
        } } }
      },
    },
  })

  assert.equal(await service.removeProjectionCache('session-a'), false)
  assert.equal(deletes, 4)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /survived deletion/)
})

test('lists only direct children and caps returned IDs while preserving the true count', async () => {
  const children = Array.from({ length: 105 }, (_, index) => ({
    header: { id: 'child-' + index, parentSession: 'parent-a' },
  }))
  const persistence = {
    async list() {
      return [
        { header: { id: 'parent-a', parentSession: 'parent-root' } },
        { header: { id: 'other-child', parentSession: 'parent-b' } },
        ...children,
      ]
    },
  }
  const service = createService({ sessionPersistence: persistence })

  const result = await service.listChildren('parent-a')
  assert.equal(result.count, 105)
  assert.equal(result.ids.length, 100)
  assert.equal(result.ids[0], 'child-0')
  assert.equal(result.ids[99], 'child-99')
})

test('attachment owner release is post-purge, optional, and fail-soft', async () => {
  const warnings = []
  const unavailable = createService({})
  assert.equal(await unavailable.releaseAttachmentOwnersAfterPurge('session-a'), undefined)

  let released
  const accepted = createService({
    fileUploads: {
      async onSessionPermanentlyPurged(sessionId) {
        released = sessionId
        return true
      },
    },
  })
  assert.equal(await accepted.releaseAttachmentOwnersAfterPurge('session-b'), true)
  assert.equal(released, 'session-b')

  const rejected = createService({
    logger: { warn: message => warnings.push(message) },
    fileUploads: {
      async onSessionPermanentlyPurged() { throw new Error('provider offline') },
    },
  })
  assert.equal(await rejected.releaseAttachmentOwnersAfterPurge('session-c'), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /references remain retained/)
})
