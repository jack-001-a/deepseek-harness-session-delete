/**
 * Host owner-service capture and live Session/Agent lifecycle methods.
 *
 * Captures the exact Host service scope before Remote calls shadow the
 * Cordis context, tracks the public AgentHandle returned by SessionController's
 * AgentRegistry, and exposes only the owner's ordered dispose/detach paths.
 */
import {
  installFileUploadTracking,
  installFileSystemTracking,
} from './attachment-cleanup.js'
import {
  resolveCordisRootContext,
  resolveCordisService,
  resolveSessionControllerAgentRegistry,
  resolveSessionControllerAgentRegistryFromAgentController,
} from './session-controller-agent-registry.js'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')
const AGENT_HANDLE_TRACKER = Symbol.for('ybbmm.dsh-session-delete.agent-handle-tracker')
const SESSION_CONTROLLER_AGENT_CONTROLLER_HOOK = Symbol.for('ybbmm.dsh-session-delete.session-controller-agent-controller-hook')

/**
 * Capture the public AgentHandle returned by every production Agent creation path.
 * The Session Controller exposes only a bare Agent after resume, so observing
 * `agent/created` is not enough to later perform the owner's ordered teardown.
 * @param agents - the Host AgentRegistry service.
 * @param fallbackContext - plugin context used only when the registry has no owner context.
 * @returns the shared tracker, or undefined when the service cannot be instrumented safely.
 */
function installAgentHandleTracking(agents, fallbackContext) {
  if (agents === null || (typeof agents !== 'object' && typeof agents !== 'function')) return undefined
  // ctx.agents is a Cordis traceable Service proxy. Defining methods on that
  // proxy is not sufficient when creation is initiated through another
  // owner's shadow context; patch the exact registered service target instead.
  const registry = agents[Symbol.for('cordis.original')] ?? agents
  let tracker
  try { tracker = registry[AGENT_HANDLE_TRACKER] } catch { tracker = undefined }
  if (tracker?.handles instanceof Map) return tracker
  tracker = { handles: new Map(), wrapped: new Set(), observing: false }
  try { Object.defineProperty(registry, AGENT_HANDLE_TRACKER, { configurable: true, value: tracker }) }
  catch (error) {
    fallbackContext?.logger?.warn(`sessionDelete: AgentHandle tracking is unavailable: ${String(error)}`)
    return undefined
  }
  let wrappedCount = 0
  for (const methodName of ['create', 'resume', 'createFromData']) {
    let original
    try { original = registry[methodName] } catch { original = undefined }
    if (typeof original !== 'function') continue
    const wrapped = async function (...args) {
      const handle = await Reflect.apply(original, this, args)
      const id = handle?.agent?.id
      if (typeof id === 'string' && typeof handle?.dispose === 'function') tracker.handles.set(id, handle)
      return handle
    }
    try {
      Object.defineProperty(registry, methodName, { configurable: true, writable: true, value: wrapped })
      tracker.wrapped.add(methodName)
      wrappedCount += 1
    } catch (error) {
      fallbackContext?.logger?.warn(`sessionDelete: could not observe agents.${methodName}(): ${String(error)}`)
    }
  }
  let ownerContext
  try { ownerContext = registry.ctx } catch { ownerContext = undefined }
  ownerContext ??= fallbackContext
  if (ownerContext && typeof ownerContext.on === 'function' && !tracker.observing) {
    try {
      ownerContext.on('agent/disposed', ({ agent }) => {
        const id = agent?.id
        if (typeof id !== 'string') return
        const current = tracker.handles.get(id)
        if (current?.agent === agent) tracker.handles.delete(id)
      })
      tracker.observing = true
    } catch (error) {
      fallbackContext?.logger?.warn(`sessionDelete: could not observe agent disposal events: ${String(error)}`)
    }
  }
  if (wrappedCount === 0) fallbackContext?.logger?.warn('sessionDelete: no public Agent creation methods could be wrapped; live Agent deletion will fail closed')
  return tracker
}

/**
 * Unwrap a Cordis-traced Service without reading its caller-rebound ctx view.
 * @param service - the injected Service view or its underlying instance.
 * @returns the underlying instance when Cordis exposes it.
 */
export function unwrapCordisService(service) {
  try {
    return service?.[Symbol.for('cordis.original')] ?? service
  } catch {
    return service
  }
}

/**
 * Observe the private Agent-controller slot at the Service boundary. DSH 0.3
 * assigns it asynchronously from SessionController's Service.init(), so an
 * eager read during plugin construction can run too early. An own-property
 * accessor preserves normal reads/writes and binds the exact AgentRegistry
 * immediately when Host initialization assigns the controller.
 * @param sessionController - injected Cordis Service view.
 * @param onRegistry - callback receiving the exact registry after initialization.
 * @returns whether the slot is observable.
 */
function installSessionControllerAgentControllerHook(sessionController, onRegistry) {
  const controller = unwrapCordisService(sessionController)
  if (controller === null || (typeof controller !== 'object' && typeof controller !== 'function')) return false
  let current
  try { current = controller.agents } catch { current = undefined }
  const bind = (agentController) => {
    const registry = resolveSessionControllerAgentRegistryFromAgentController(agentController)
    if (registry !== undefined) onRegistry(registry)
  }
  bind(current)
  try {
    if (controller[SESSION_CONTROLLER_AGENT_CONTROLLER_HOOK]) return true
  } catch {}
  let descriptor
  try { descriptor = Object.getOwnPropertyDescriptor(controller, 'agents') } catch { descriptor = undefined }
  if (descriptor?.configurable === false) return current !== undefined
  if (descriptor !== undefined && !('value' in descriptor)) return current !== undefined
  if (descriptor !== undefined && descriptor.writable === false) return current !== undefined
  const initial = descriptor?.value ?? current
  let agentController = initial
  try {
    Object.defineProperty(controller, 'agents', {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get() { return agentController },
      set(value) {
        agentController = value
        bind(value)
      },
    })
    Object.defineProperty(controller, SESSION_CONTROLLER_AGENT_CONTROLLER_HOOK, {
      configurable: true,
      value: true,
    })
    return true
  } catch {
    return current !== undefined
  }
}

/**
 * Capture the dependencies admitted by the plugin's inject scope before the
 * API Gateway replaces the Service's public ctx with a per-call context.
 *
 * Reflect.get(name) bypasses the inject check but still resolves from the
 * plugin context at construction time. The resulting service references are
 * stored under a Symbol so Cordis's traceable Service proxy does not rebind
 * them when a Remote method is invoked.
 * @param ctx - the plugin context passed to apply().
 * @returns a plain, stable dependency facade.
 */
export function captureOwnerServices(ctx) {
  const services = Object.create(null)
  const names = [
    'sessionPersistence',
    'sessions',
    'workspaceRegistry',
    'sessionController',
    'fileUploads',
    'attachments',
    'fs',
    'storageDomain',
    'agents',
  ]
  for (const name of names) {
    let value
    try {
      value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      value = undefined
    }
    if (value === undefined) {
      try {
        value = ctx?.[name]
      } catch {
        value = undefined
      }
    }
    services[name] = value
  }
  try { services.logger = ctx?.logger } catch { services.logger = undefined }
  // Keep a live binding because SessionController assigns its ApiSessionAgentController
  // from asynchronous Service.init(), which may run after this plugin's constructor.
  const agentBinding = { registry: services.agents, tracker: undefined }
  Object.defineProperty(services, 'agents', {
    configurable: false,
    enumerable: true,
    get: () => agentBinding.registry,
  })
  Object.defineProperty(services, 'agentHandleTracker', {
    configurable: false,
    enumerable: true,
    get: () => agentBinding.tracker,
  })
  const bindAgentRegistry = (registry) => {
    if (registry === undefined || registry === null) return
    agentBinding.registry = registry
    agentBinding.tracker = installAgentHandleTracking(registry, ctx)
  }
  // The injected SessionController can be a Cordis scope view. Observe both
  // that view and the root Host service, which is the instance Web calls use.
  const rootContext = resolveCordisRootContext(ctx)
  const rootSessionController = resolveCordisService(rootContext, 'sessionController')
  installSessionControllerAgentControllerHook(rootSessionController, bindAgentRegistry)
  const bindCurrentSessionControllerAgentRegistry = () => {
    const registry = resolveSessionControllerAgentRegistry(services.sessionController, rootContext)
    if (registry === undefined || registry === null) return false
    bindAgentRegistry(registry)
    return true
  }
  services.bindSessionControllerAgentRegistry = bindCurrentSessionControllerAgentRegistry
  services.inspectSessionControllerBinding = () => {
    let injectedController
    try { injectedController = unwrapCordisService(services.sessionController) } catch { injectedController = undefined }
    let rootController
    try { rootController = unwrapCordisService(resolveCordisService(rootContext, 'sessionController')) } catch { rootController = undefined }
    let injectedAgentController
    let rootAgentController
    try { injectedAgentController = injectedController?.agents } catch {}
    try { rootAgentController = rootController?.agents } catch {}
    return {
      rootContextPresent: rootContext !== undefined && rootContext !== null,
      rootServicePresent: rootController !== undefined && rootController !== null,
      injectedServicePresent: injectedController !== undefined && injectedController !== null,
      sameController: rootController === injectedController,
      rootAgentControllerPresent: rootAgentController !== undefined && rootAgentController !== null,
      injectedAgentControllerPresent: injectedAgentController !== undefined && injectedAgentController !== null,
      rootRegistryPresent: resolveSessionControllerAgentRegistryFromAgentController(rootAgentController) !== undefined,
      injectedRegistryPresent: resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController) !== undefined,
      boundRegistryPresent: agentBinding.registry !== undefined && agentBinding.registry !== null,
      sameRootAndInjectedRegistry: unwrapCordisService(
        resolveSessionControllerAgentRegistryFromAgentController(rootAgentController),
      ) === unwrapCordisService(resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController)),
      sameBoundRegistryAsRoot: unwrapCordisService(agentBinding.registry)
        === unwrapCordisService(resolveSessionControllerAgentRegistryFromAgentController(rootAgentController)),
      sameBoundRegistryAsInjected: unwrapCordisService(agentBinding.registry)
        === unwrapCordisService(resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController)),
      trackerWrapped: [...(agentBinding.tracker?.wrapped ?? [])],
      trackedSessionIds: [...(agentBinding.tracker?.handles?.keys() ?? [])],
      getRootContext: () => rootContext,
      getRootController: () => rootController,
      getInjectedController: () => injectedController,
      getRootRegistry: () => resolveSessionControllerAgentRegistryFromAgentController(rootAgentController),
      getInjectedRegistry: () => resolveSessionControllerAgentRegistryFromAgentController(injectedAgentController),
      getBoundRegistry: () => agentBinding.registry,
    }
  }
  // The injected AgentRegistry is only a fallback. Capture the registry from
  // ApiSessionAgentController as soon as DSH finishes assigning that owner.
  bindAgentRegistry(services.agents)
  installSessionControllerAgentControllerHook(services.sessionController, bindAgentRegistry)
  bindCurrentSessionControllerAgentRegistry()
  services.fileUploadTracker = installFileUploadTracking(services.fileUploads, services.logger)
  services.workspaceFileTracker = installFileSystemTracking(services.fs, services.logger, ctx)
  for (const name of ['waterfall', 'parallel', 'emit']) {
    try {
      const method = ctx?.[name]
      services[name] = typeof method === 'function' ? method.bind(ctx) : undefined
    } catch {
      services[name] = undefined
    }
  }
  services.get = (name) => services[name]
  return Object.freeze(services)
}


export function createSessionAgentLifecycleMethods({ SessionDeleteError, optionalService }) {
  class SessionAgentLifecycleMethods {
  /**
   * Fully release a live Agent through the public handle returned to its owner.
   * @param sessionId - durable Session identity.
   * @param agent - the exact Agent currently published for this Session.
   */
  async disposeLiveAgent(sessionId, agent) {
    const ctx = this[OWNER_SERVICES]
    // Last-chance refresh is safe and idempotent; a missing handle still fails closed.
    try { ctx.bindSessionControllerAgentRegistry?.() } catch {}
    const tracker = ctx.agentHandleTracker
    const handle = tracker?.handles?.get(sessionId)
    if (!handle || handle.agent !== agent || typeof handle.dispose !== 'function') {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: live Agent "${sessionId}" has no captured public AgentHandle; nothing was removed`,
        { sessionId, reason: 'missing-agent-handle' },
      )
    }
    try {
      await handle.dispose()
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the owner of live Agent "${sessionId}" could not finish teardown; nothing was removed`,
        { sessionId, reason: 'agent-dispose-failed', causeName: error?.name },
      )
    }
    tracker.handles.delete(sessionId)
    const agents = optionalService(ctx, 'agents')
    const sessions = optionalService(ctx, 'sessions')
    if (agents?.get?.(sessionId) !== undefined || sessions?.get?.(sessionId) !== undefined) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the live Agent "${sessionId}" did not fully leave its Host registries; nothing was removed`,
        { sessionId, reason: 'agent-still-registered' },
      )
    }
  }

  /**
   * Detach a live Session that has no Agent, using its exact Store capability.
   * @param sessionId - durable Session identity.
   */
  detachSession(sessionId) {
    const ctx = this[OWNER_SERVICES]
    const sessions = optionalService(ctx, 'sessions')
    const entry = sessions?.store?.get(sessionId)
    if (!entry) {
      if (sessions?.get?.(sessionId) !== undefined) {
        throw new SessionDeleteError(
          'session-delete/live-owner-unavailable',
          `sessionDelete: the live Session "${sessionId}" has no exact detach capability; nothing was removed`,
          { sessionId, reason: 'missing-session-entry' },
        )
      }
      return
    }
    try {
      if (typeof entry.detach === 'function') entry.detach()
      else if (typeof sessions.detachEntered === 'function') sessions.detachEntered(entry)
      else throw new Error('The Session Store exposes no detach capability.')
    } catch (error) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the live Session "${sessionId}" could not be detached safely; nothing was removed`,
        { sessionId, reason: 'session-detach-failed', causeName: error?.name },
      )
    }
    if (sessions.get?.(sessionId) !== undefined) {
      throw new SessionDeleteError(
        'session-delete/live-owner-unavailable',
        `sessionDelete: the live Session "${sessionId}" remained registered after detach; nothing was removed`,
        { sessionId, reason: 'session-still-registered' },
      )
    }
  }

  }
  return Object.fromEntries(
    Object.getOwnPropertyNames(SessionAgentLifecycleMethods.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => [name, SessionAgentLifecycleMethods.prototype[name]]),
  )
}
