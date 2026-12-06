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


/**
 * Whether a package export target is confined to the package root.
 *
 * Targets follow Node's package-exports relative-path convention. Encoded
 * separators, encoded traversal, control characters, backslashes, empty
 * segments, node_modules segments and multiple pattern wildcards are rejected
 * to avoid platform-dependent or ambiguous path interpretation.
 *
 * @param {unknown} target - the value from package.json exports.
 * @returns {boolean} whether the target is a safe package-relative path.
 */
export function isSafePackageExportTarget(target) {
  if (typeof target !== 'string' || !target.startsWith('./') || /[\s\\%?#\0-\x1f\x7f]/.test(target)) {
    return false
  }

  const segments = target.slice(2).split('/')
  if (segments.length === 0 || segments.some((segment) =>
    segment.length === 0 || segment === '.' || segment === '..' || segment === 'node_modules',
  )) {
    return false
  }

  let wildcardCount = 0
  for (const segment of segments) {
    for (const character of segment) {
      if (character === '*') wildcardCount += 1
    }
  }
  return wildcardCount <= 1
}

/**
 * Whether npm's files allowlist includes a package export target.
 *
 * Exact patterns and directory-recursive patterns (for example docs/**)
 * are supported. Package export wildcards are matched only by an identical
 * allowlist pattern or a recursive parent directory.
 *
 * @param {unknown} target - a validated package export target.
 * @param {unknown} packageFiles - the package.json files allowlist.
 * @returns {boolean} whether the export is included in the npm archive.
 */
export function isPackageExportIncluded(target, packageFiles) {
  if (!isSafePackageExportTarget(target) || !Array.isArray(packageFiles)) return false
  const exportPath = target.slice(2)

  return packageFiles.some((pattern) => {
    if (typeof pattern !== 'string' || pattern.length === 0) return false
    const normalized = pattern.replace(/^\\.\\//, '')
    if (normalized === exportPath) return true
    if (normalized.endsWith('/**')) {
      const directory = normalized.slice(0, -3)
      return exportPath.startsWith(directory + '/')
    }
    if (normalized.endsWith('/')) return exportPath.startsWith(normalized)
    return false
  })
}
