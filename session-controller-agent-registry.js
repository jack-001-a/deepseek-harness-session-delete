/**
 * Resolve the AgentRegistry owned by DSH 0.3 SessionController.
 *
 * Cordis can expose a service value while its provider fiber is still
 * initializing. The default strict lookup intentionally hides inactive
 * providers, so service and registry lookups retry with strict=false.
 *
 * The plugin's injected SessionController may be a scope-specific Cordis
 * view. The root context is the authoritative Host composition used by the
 * Web UI and is therefore checked first; the injected view remains a fallback
 * for Hosts without a root-level registration.
 *
 * @param {unknown} agentController - SessionController's ApiSessionAgentController.
 * @returns {unknown} the exact owner registry, or undefined when unavailable.
 */
export function resolveSessionControllerAgentRegistryFromAgentController(agentController) {
  let ownerContext
  try { ownerContext = agentController?.ctx } catch { ownerContext = undefined }
  if (ownerContext === undefined || ownerContext === null) return undefined

  let registry
  if (typeof ownerContext.get === 'function') {
    try { registry = ownerContext.get('agents') } catch {}
    if (registry === undefined || registry === null) {
      try { registry = ownerContext.get('agents', false) } catch {}
    }
  }
  if (registry === undefined || registry === null) {
    try { registry = ownerContext.agents } catch {}
  }
  return registry === null ? undefined : registry
}

/**
 * Read one Cordis service without requiring an active provider fiber.
 *
 * @param {unknown} context - a Cordis Context or compatible context view.
 * @param {string} name - service name.
 * @returns {unknown} the service or undefined.
 */
export function resolveCordisService(context, name) {
  if (context === null || context === undefined) return undefined
  if (typeof context.get === 'function') {
    let service
    try { service = context.get(name) } catch {}
    if (service === undefined || service === null) {
      try { service = context.get(name, false) } catch {}
    }
    if (service !== undefined && service !== null) return service
  }
  try { return context[name] } catch { return undefined }
}

/**
 * Unwrap a Cordis-traced SessionController and resolve its owner registry.
 *
 * @param {unknown} sessionController - injected or root SessionController view.
 * @returns {unknown} the controller-owned AgentRegistry, or undefined.
 */
export function resolveSessionControllerAgentRegistryFromService(sessionController) {
  let controller = sessionController
  try { controller = sessionController?.[Symbol.for('cordis.original')] ?? sessionController } catch {}
  let agentController
  try { agentController = controller?.agents } catch { agentController = undefined }
  return resolveSessionControllerAgentRegistryFromAgentController(agentController)
}

/**
 * Resolve the registry from the root Host service first, then the injected view.
 *
 * @param {unknown} injectedSessionController - plugin-scope SessionController.
 * @param {unknown} rootContext - Cordis root context, when available.
 * @returns {unknown} the exact registry used by the root Host, or its injected fallback.
 */
export function resolveSessionControllerAgentRegistry(injectedSessionController, rootContext) {
  const rootSessionController = resolveCordisService(rootContext, 'sessionController')
  const rootRegistry = resolveSessionControllerAgentRegistryFromService(rootSessionController)
  if (rootRegistry !== undefined && rootRegistry !== null) return rootRegistry
  return resolveSessionControllerAgentRegistryFromService(injectedSessionController)
}
