import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveSessionControllerAgentRegistryFromAgentController } from '../session-controller-agent-registry.js'

test('uses the active AgentRegistry when the strict Cordis lookup succeeds', () => {
  const registry = { id: 'active' }
  const calls = []
  const result = resolveSessionControllerAgentRegistryFromAgentController({
    ctx: {
      get(...args) {
        calls.push(args)
        return registry
      },
    },
  })

  assert.equal(result, registry)
  assert.deepEqual(calls, [['agents']])
})

test('retries a registered-but-inactive AgentRegistry with strict=false', () => {
  const registry = { id: 'initializing' }
  const calls = []
  const result = resolveSessionControllerAgentRegistryFromAgentController({
    ctx: {
      get(...args) {
        calls.push(args)
        return args.length === 1 ? undefined : registry
      },
    },
  })

  assert.equal(result, registry)
  assert.deepEqual(calls, [['agents'], ['agents', false]])
})

test('falls back to the owner context property when get cannot resolve a registry', () => {
  const registry = { id: 'property-fallback' }
  const result = resolveSessionControllerAgentRegistryFromAgentController({
    ctx: {
      get() { throw new Error('provider is not active') },
      agents: registry,
    },
  })

  assert.equal(result, registry)
})

test('returns undefined when the AgentController or owner registry is unavailable', () => {
  assert.equal(resolveSessionControllerAgentRegistryFromAgentController(undefined), undefined)
  assert.equal(resolveSessionControllerAgentRegistryFromAgentController({ ctx: undefined }), undefined)
  assert.equal(resolveSessionControllerAgentRegistryFromAgentController({ ctx: { get: () => undefined } }), undefined)
})

test('contains throwing context accessors and lookup methods', () => {
  const controller = Object.defineProperty({}, 'ctx', {
    get() { throw new Error('ctx unavailable') },
  })
  assert.equal(resolveSessionControllerAgentRegistryFromAgentController(controller), undefined)
})
