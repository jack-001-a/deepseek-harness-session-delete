import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  resolveCordisRootContext,
  resolveCordisService,
  resolveSessionControllerAgentRegistry,
  resolveSessionControllerAgentRegistryFromAgentController,
} from '../session-controller-agent-registry.js'

test('resolves the Cordis root Context from the standard root symbol', () => {
  const root = { id: 'root' }
  const scope = { [Symbol.for('cordis.root')]: root }
  assert.equal(resolveCordisRootContext(scope), root)
})

test('resolves the Cordis root Context from the original ReflectService when the scope hides it', () => {
  const root = { id: 'reflect-root' }
  const originalReflect = { ctx: root }
  const reflectProxy = {
    [Symbol.for('cordis.original')]: originalReflect,
    ctx: { id: 'shadow-context' },
  }
  const scope = { reflect: reflectProxy }
  assert.equal(resolveCordisRootContext(scope), root)
})

test('returns undefined when neither the root symbol nor ReflectService is available', () => {
  assert.equal(resolveCordisRootContext(undefined), undefined)
  assert.equal(resolveCordisRootContext({}), undefined)
  assert.equal(resolveCordisRootContext({ reflect: {} }), undefined)
})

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

test('resolves Cordis services with active and non-strict lookups before property access', () => {
  const service = { id: 'service' }
  const calls = []
  const context = {
    get(...args) {
      calls.push(args)
      return args.length === 1 ? undefined : service
    },
    sessionController: { id: 'property' },
  }

  assert.equal(resolveCordisService(context, 'sessionController'), service)
  assert.deepEqual(calls, [['sessionController'], ['sessionController', false]])
})

test('prefers the root Host SessionController registry over the injected scope registry', () => {
  const rootRegistry = { id: 'root-owner' }
  const injectedRegistry = { id: 'injected-scope' }
  const rootSessionController = {
    agents: { ctx: { get: () => rootRegistry } },
  }
  const injectedSessionController = {
    agents: { ctx: { get: () => injectedRegistry } },
  }
  const rootContext = {
    get(name) { return name === 'sessionController' ? rootSessionController : undefined },
  }

  assert.equal(
    resolveSessionControllerAgentRegistry(injectedSessionController, rootContext),
    rootRegistry,
  )
})

test('falls back to the injected SessionController when the root service is absent', () => {
  const injectedRegistry = { id: 'injected-fallback' }
  const injectedSessionController = {
    agents: { ctx: { get: () => injectedRegistry } },
  }

  assert.equal(resolveSessionControllerAgentRegistry(injectedSessionController, {}), injectedRegistry)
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
