/**
 * Small, pure predicates shared by the repository checks and their tests.
 *
 * Keep these rules dependency-free so they run on every supported Node
 * version and on every CI platform.
 */

const REMOTE_ACTION_REFERENCE =
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[a-f0-9]{40}$/i

/**
 * Whether a workflow action reference is immutable and safely addressable.
 *
 * Marketplace actions must point at a complete commit SHA. A local action is
 * allowed only through a normalized repository-relative path; traversal,
 * empty path segments and Windows separators are rejected.
 *
 * @param {unknown} reference - the value from a workflow `uses:` field.
 * @returns {boolean} whether the reference passes the repository policy.
 */
export function isPinnedActionReference(reference) {
  if (typeof reference !== 'string' || reference.length === 0 || /\s/.test(reference)) {
    return false
  }

  if (reference.startsWith('./')) {
    if (reference.includes('\\')) return false
    const segments = reference.slice(2).split('/')
    return segments.length > 0 && segments.every((segment) =>
      segment.length > 0 && segment !== '.' && segment !== '..',
    )
  }

  return REMOTE_ACTION_REFERENCE.test(reference)
}
