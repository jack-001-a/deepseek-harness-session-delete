import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  captureOwnerServices,
  createSessionAgentLifecycleMethods,
} from '../session-agent-lifecycle.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')

class TestSessionDeleteError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}

function createService(ownerServices) {
  const methods = createSessionAgentLifecycleMethods({
    SessionDeleteError: TestSessionDeleteError,
    optionalService: (ctx, name) => ctx.get(name),
  })
  return Object.assign({ [OWNER_SERVICES]: ownerServices }, methods)
}

test('captures public AgentHandles and removes only the matching disposed handle', async () => {
  const listeners = new Map()
  const registry = {
    ctx: {
      on(name, listener) {
        listeners.set(name, listener)
      },
    },
    async create(id) {
      return { agent: { id }, dispose: async () => {} }
    },
    async resume(id) {
      return { agent: { id }, dispose: async () => {} }
    },
    async createFromData(id) {
      return { agent: { id }, dispose: async () => {} }
    },
  }
  const context = {
    agents: registry,
    logger: { warn() {} },
    get(name) { return this[name] },
  }

  const owner = captureOwnerServices(context)
  const cases = [
    ['create', 'created-session'],
    ['resume', 'resumed-session'],
    ['createFromData', 'restored-session'],
  ]
  const handles = []
  for (const [method, id] of cases) {
    const handle = await owner.agents[method](id)
    handles.push(handle)
    assert.equal(owner.agentHandleTracker.handles.get(id), handle)
  }
  assert.deepEqual(
    [...owner.agentHandleTracker.wrapped].sort(),
    ['create', 'createFromData', 'resume'],
  )

  const disposed = listeners.get('agent/disposed')
  assert.equal(typeof disposed, 'function')
  disposed({ agent: handles[0].agent })
  assert.equal(owner.agentHandleTracker.handles.has('created-session'), false)
  assert.equal(owner.agentHandleTracker.handles.get('resumed-session'), handles[1])
  assert.equal(owner.agentHandleTracker.handles.get('restored-session'), handles[2])
})

test('disposes the exact captured AgentHandle before confirming Host registry removal', async () => {
  const agent = { id: 'live-session' }
  let disposeCount = 0
  let refreshed = 0
  const handle = {
    agent,
    async dispose() { disposeCount += 1 },
  }
  const tracker = { handles: new Map([['live-session', handle]]) }
  const owner = {
    agentHandleTracker: tracker,
    bindSessionControllerAgentRegistry() { refreshed += 1 },
    agents: { get() { return undefined } },
    sessions: { get() { return undefined } },
    get(name) { return this[name] },
  }

  const service = createService(owner)
  await service.disposeLiveAgent('live-session', agent)
  assert.equal(disposeCount, 1)
  assert.equal(refreshed, 1)
  assert.equal(tracker.handles.has('live-session'), false)
})

test('refuses live Agent disposal when the exact public handle is unavailable', async () => {
  const agent = { id: 'unowned-session' }
  const owner = {
    agentHandleTracker: { handles: new Map() },
    agents: { get(id) { return id === agent.id ? agent : undefined } },
    sessions: { get() { return undefined } },
    get(name) { return this[name] },
  }
  const service = createService(owner)

  await assert.rejects(
    service.disposeLiveAgent(agent.id, agent),
    error => error.code === 'session-delete/live-owner-unavailable'
      && error.details.reason === 'missing-agent-handle',
  )
})

test('detaches a no-Agent Session through its exact Store entry', () => {
  let detachCount = 0
  const entry = { detach() { detachCount += 1 } }
  const sessions = {
    store: { get(id) { return id === 'stored-live-session' ? entry : undefined } },
    get() { return undefined },
  }
  const owner = {
    sessions,
    get(name) { return this[name] },
  }
  const service = createService(owner)

  service.detachSession('stored-live-session')
  assert.equal(detachCount, 1)
})

test('fails closed when a live Session has no exact Store detach capability', () => {
  const sessions = {
    store: { get() { return undefined } },
    get() { return { id: 'still-live' } },
  }
  const owner = {
    sessions,
    get(name) { return this[name] },
  }
  const service = createService(owner)

  assert.throws(
    () => service.detachSession('still-live'),
    error => error.code === 'session-delete/live-owner-unavailable'
      && error.details.reason === 'missing-session-entry',
  )
})
