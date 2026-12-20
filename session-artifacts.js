/**
 * Stable facade for the Host Session artifact method groups.
 *
 * Keep the original factory and prototype method names while separating
 * provider-path trust from physical filesystem mutations.
 */
import { createSessionArtifactLocatorMethods } from './session-artifact-locator.js'
import { createSessionArtifactMutationMethods } from './session-artifact-operations.js'

export function createSessionArtifactMethods(options = {}) {
  return {
    ...createSessionArtifactLocatorMethods(options),
    ...createSessionArtifactMutationMethods(options),
  }
}
