/**
 * Validated attachment-reference inventory primitives.
 *
 * The scanner is deliberately iterative and bounded: Session event payloads
 * are treated as untrusted graphs, not assumed to be shallow JSON trees.
 */
export const ATTACHMENT_DIGEST_PATTERN = /^sha256:([a-f0-9]{64})$/u
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export class AttachmentCleanupError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'AttachmentCleanupError'
    this.code = 'session-delete/files-unsupported'
    this.details = details
  }
}

/** Walk JSON event values without trusting their nesting or object identity. */
export function collectAttachmentReferences(values) {
  const refs = new Map()
  const seen = new WeakSet()
  const stack = [{ value: values, depth: 0 }]
  let visited = 0
  while (stack.length > 0) {
    const { value, depth } = stack.pop()
    if (value === null || typeof value !== 'object') continue
    if (seen.has(value)) continue
    seen.add(value)
    visited += 1
    if (visited > 2_000_000 || depth > 128) {
      throw new AttachmentCleanupError('The Session attachment inventory exceeds the safe scan limit.')
    }

    const digest = typeof value.attachmentId === 'string' ? ATTACHMENT_DIGEST_PATTERN.exec(value.attachmentId)?.[1] : undefined
    if (digest !== undefined && Number.isSafeInteger(value.bytes) && value.bytes >= 0) {
      if (typeof value.mediaType === 'string' && IMAGE_TYPES.has(value.mediaType)
        && Number.isSafeInteger(value.width) && value.width > 0
        && Number.isSafeInteger(value.height) && value.height > 0) {
        const ref = {
          kind: 'image',
          attachmentId: value.attachmentId,
          mediaType: value.mediaType,
          bytes: value.bytes,
          width: value.width,
          height: value.height,
          ...(typeof value.name === 'string' ? { name: value.name } : {}),
        }
        refs.set('image:' + digest, ref)
      } else if (typeof value.name === 'string' && value.name.length > 0) {
        const ref = { kind: 'file', attachmentId: value.attachmentId, name: value.name, bytes: value.bytes }
        refs.set('file:' + digest + ':' + value.name, ref)
      }
    }

    for (const key of Object.keys(value)) {
      let child
      try { child = value[key] } catch { continue }
      if (child !== null && typeof child === 'object') stack.push({ value: child, depth: depth + 1 })
    }
  }
  return [...refs.values()]
}
