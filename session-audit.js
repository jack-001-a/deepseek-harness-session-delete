/**
 * Metadata-only Session Delete audit trail.
 *
 * Audit failures are deliberately fail-soft: a completed Session mutation
 * must never be reported as failed only because its audit record could not
 * be written. Reads and writes remain bounded and reject linked or unsafe
 * filesystem entries before opening or replacing the trail.
 */
import { Buffer } from 'node:buffer'
import { constants as fsConstants } from 'node:fs'
import { open, lstat, writeFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')
const AUDIT_FILE_NAME = 'audit.jsonl'
const AUDIT_MAX_RECORDS = 1000
const AUDIT_MAX_BYTES = 1024 * 1024
const AUDIT_MAX_RECORD_BYTES = 8 * 1024
const AUDIT_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number'
  ? fsConstants.O_NOFOLLOW
  : 0

/**
 * Refuse audit locations that could redirect reads or writes to unrelated data.
 * The audit trail is metadata-only, but it is still a persistent write surface.
 */
async function assertSafeAuditPath(root, file) {
  const rootStat = await lstat(root).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Refusing to use a missing, non-directory, or symbolic-link audit root.')
  }

  const fileStat = await lstat(file).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (fileStat && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new Error('Refusing to read or write an audit trail that is not a regular file.')
  }
  if (fileStat && Number.isFinite(fileStat.nlink) && fileStat.nlink > 1) {
    throw new Error('Refusing to write an audit trail with multiple hard links.')
  }
}

const AUDIT_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number'
  ? fsConstants.O_NOFOLLOW
  : 0

export function createAuditMethods() {
  return {
  /**
   * Append one record to the audit trail.
   *
   * The trail records what happened, never what was said: only ids, counts
   * and timestamps are written, so the file can be kept on disk without
   * carrying conversation content. A failing trail never fails the action it
   * describes.
   * @param action - the mutation that was attempted.
   * @param sessionId - durable Session identity.
   * @param ok - whether the mutation succeeded.
   * @param extra - the optional code, child count and mode.
   */
  async audit(action, sessionId, ok, extra = {}) {
    const root = this.trashRoot()
    if (root === undefined) return
    const record = {
      at: new Date().toISOString(),
      action,
      sessionId,
      ok,
      ...(typeof extra.code === 'string' ? { code: extra.code } : {}),
      ...(typeof extra.children === 'number' ? { children: extra.children } : {}),
      ...(typeof extra.mode === 'string' ? { mode: extra.mode } : {}),
      ...(Number.isSafeInteger(extra.attempts) && extra.attempts > 0 ? { attempts: extra.attempts } : {}),
      ...(extra.partial === true ? { partial: true } : {}),
    }
    const line = JSON.stringify(record) + '\n'
    const recordBytes = Buffer.byteLength(line, 'utf8')
    try {
      await this.withAuditLock(async () => {
        if (recordBytes > AUDIT_MAX_RECORD_BYTES) {
          throw new Error('Refusing an audit record larger than 8 KiB.')
        }
        const safeRoot = await this.resolveTrashRoot({ create: true })
        if (safeRoot === undefined) throw new Error('The Session Store root is unavailable.')
        const file = join(safeRoot, AUDIT_FILE_NAME)
        await assertSafeAuditPath(safeRoot, file)
        const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND |
          fsConstants.O_CREAT | AUDIT_NOFOLLOW
        const handle = await open(file, flags, 0o600)
        try {
          const fileStat = await handle.stat()
          if (!fileStat.isFile() || (Number.isFinite(fileStat.nlink) && fileStat.nlink > 1)) {
            throw new Error('Refusing to append to an unsafe audit trail file.')
          }
          if (fileStat.size + recordBytes > AUDIT_MAX_BYTES) {
            throw new Error('Audit trail reached its 1 MiB storage limit; preserving existing records.')
          }
          await handle.writeFile(line, 'utf8')
        } finally {
          await handle.close()
        }
        this.auditRecords = undefined
        await this.trimAudit(file)
      })
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn('sessionDelete: writing the audit trail failed: ' + String(error))
    }
  }
  },

  async trimAudit(file) {
    let text
    await assertSafeAuditPath(dirname(file), file)
    if (this.auditRecords === undefined) {
      text = await this.readAuditTrail(file)
      this.auditRecords =
        text === undefined ? 0 : text.split('\n').filter((line) => line.length > 0).length
    } else {
      this.auditRecords += 1
    }
    if (this.auditRecords <= AUDIT_MAX_RECORDS) return
    if (text === undefined) {
      text = await this.readAuditTrail(file)
      if (text === undefined) {
        this.auditRecords = 0
        return
      }
    }
    const lines = text.split('\n').filter((line) => line.length > 0)
    const kept = lines.slice(Math.floor(lines.length / 2))
    const temporary = join(dirname(file), '.' + AUDIT_FILE_NAME + '.' + process.pid + '.' + randomUUID() + '.tmp')
    try {
      await writeFile(temporary, kept.join('\n') + '\n', {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      })
      await assertSafeAuditPath(dirname(file), file)
      await rename(temporary, file)
      this.auditRecords = kept.length
    } catch (error) {
      this[OWNER_SERVICES].logger?.warn('sessionDelete: trimming the audit trail failed: ' + String(error))
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  },

  /**
   * Read the whole audit trail, or undefined when it cannot be read.
   * @param file - the audit trail file.
   * @returns the file's text, or undefined.
   */
  async readAuditTrail(file) {
    let handle
    try {
      await assertSafeAuditPath(dirname(file), file)
      handle = await open(file, fsConstants.O_RDONLY | AUDIT_NOFOLLOW)
      const fileStat = await handle.stat()
      if (!fileStat.isFile() || (Number.isFinite(fileStat.nlink) && fileStat.nlink > 1)) {
        throw new Error('Refusing to read an unsafe audit trail file.')
      }
      if (fileStat.size > AUDIT_MAX_BYTES) {
        throw new Error(`Audit trail exceeds its ${AUDIT_MAX_BYTES / 1024 / 1024} MiB read limit.`)
      }
      const bytes = Buffer.allocUnsafe(AUDIT_MAX_BYTES + 1)
      let total = 0
      while (total < bytes.length) {
        const { bytesRead } = await handle.read(bytes, total, bytes.length - total, null)
        if (bytesRead === 0) break
        total += bytesRead
      }
      if (total > AUDIT_MAX_BYTES) {
        throw new Error(`Audit trail grew beyond its ${AUDIT_MAX_BYTES / 1024 / 1024} MiB read limit.`)
      }
      return bytes.subarray(0, total).toString('utf8')
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => {})
    }
  }  }
}
