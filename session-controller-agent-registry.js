/**
 * Resolve the AgentRegistry owned by DSH 0.3 SessionController.
 *
 * Cordis can expose a service value while its provider fiber is still
 * initializing. The default strict lookup intentionally hides inactive
 * providers, so retry with strict=false before falling back to the injected
 * context property. This helper never guesses a registry from another scope.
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
