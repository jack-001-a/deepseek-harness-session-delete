/**
 * Host-owned Session metadata operations.
 *
 * This module bounds retention configuration, clears the session-list
 * projection after irreversible removal, enumerates fork metadata, and
 * releases optional attachment ownership only after an artifact is gone.
 * It deliberately receives the Host's small shared helpers instead of
 * importing the bundle entrypoint.
 */
const OWNER_SERVICES = Symbol.for('ybbmm.dsh-session-delete.owner-services')
const CACHE_ATTEMPTS = 4
const CACHE_RETRY_MS = 60
const CHILD_LIMIT = 100
const DEFAULT_RETENTION_DAYS = 7
const MAX_RETENTION_DAYS = 3650

export function createSessionHostMetadataMethods({ optionalService, delay }) {
  class SessionHostMetadataMethods {
    /**
     * Tell an optional Host attachment provider that a Session artifact is now
     * irreversibly gone. Failure is fail-soft: stale owners are safe leaks, while
     * releasing before artifact removal would risk deleting still-restorable data.
     * @param sessionId - permanently purged Session identity.
     * @returns whether a provider accepted the owner-release notification.
     */
    async releaseAttachmentOwnersAfterPurge(sessionId) {
      const fileUploads = this[OWNER_SERVICES].fileUploads
      if (typeof fileUploads?.onSessionPermanentlyPurged !== 'function') return undefined
      try {
        return await fileUploads.onSessionPermanentlyPurged(sessionId) === true
      } catch (error) {
        this[OWNER_SERVICES].logger?.warn(
          'sessionDelete: session "' + sessionId + '" was purged, but attachment-owner release failed; references remain retained: ' + String(error),
        )
        return false
      }
    }

    /**
     * Read and bound the retention window from the configuration.
     *
     * A negative or non-numeric value falls back to the default. Large finite
     * values are capped as well: an effectively permanent Trash would otherwise
     * grow without a practical retention limit.
     * @param value - the configured number of days.
     * @returns the retention window in days.
     */
    readRetentionDays(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return DEFAULT_RETENTION_DAYS
      }
      const days = Math.floor(value)
      if (days > MAX_RETENTION_DAYS) {
        this[OWNER_SERVICES].logger?.warn(
          'sessionDelete: retentionDays exceeds the maximum of ' + MAX_RETENTION_DAYS + '; it was clamped to ' + MAX_RETENTION_DAYS + ' days',
        )
        return MAX_RETENTION_DAYS
      }
      return days
    }

    /**
     * Drop the stored projection-cache record of one session.
     *
     * A live session's disposal checkpoint is written asynchronously right after
     * the detach, so one delete can be followed by the row reappearing. The row
     * is re-checked until it stays gone; a row that survives the whole budget is
     * only logged, because the log is already deleted and every reader
     * re-validates a cached row against the header — a stale hint must not turn
     * a successful deletion into a failure.
     * @param sessionId - durable Session identity.
     */
    async removeProjectionCache(sessionId) {
      const storageDomain = optionalService(this[OWNER_SERVICES], 'storageDomain')
      if (!storageDomain || typeof storageDomain.get !== 'function') return true
      let table
      try {
        const domain = storageDomain.get('session_projcache')
        if (!domain || typeof domain.table !== 'function') return true
        table = domain.table('sessions')
      } catch (error) {
        this[OWNER_SERVICES].logger?.warn(
          'sessionDelete: opening the projection cache for "' + sessionId + '" failed: ' + String(error),
        )
        return false
      }
      for (let attempt = 0; attempt < CACHE_ATTEMPTS; attempt++) {
        try {
          if (table.get(sessionId) === undefined) return true
          await table.delete(sessionId)
        } catch (error) {
          this[OWNER_SERVICES].logger?.warn(
            'sessionDelete: dropping the projection cache of "' + sessionId + '" failed: ' + String(error),
          )
          return false
        }
        if (attempt < CACHE_ATTEMPTS - 1) await delay(CACHE_RETRY_MS)
      }
      try {
        if (table.get(sessionId) !== undefined) {
          this[OWNER_SERVICES].logger?.warn(
            'sessionDelete: projection cache row for "' + sessionId + '" survived deletion; it is re-validated on the next read',
          )
          return false
        }
      } catch {
        // A closed domain cannot hold a stale row for the browser either.
      }
      return true
    }

    /**
     * Stored sessions whose header names sessionId as their parent.
     *
     * Deleting a parent does not delete its forks; naming them lets the browser
     * say so instead of leaving a silently orphaned lineage. The list is capped
     * so one deletion cannot drag an unbounded number of ids across the wire;
     * the true count is reported next to the capped list.
     * @param sessionId - durable Session identity being deleted.
     * @returns the capped child ids and their true count.
     */
    async listChildren(sessionId) {
      const persistence = this[OWNER_SERVICES].sessionPersistence
      if (!persistence || typeof persistence.list !== 'function') return { ids: [], count: 0 }
      try {
        const snapshots = await persistence.list()
        const ids = snapshots
          .map((snapshot) => snapshot?.header)
          .filter((header) => header && header.id !== sessionId && header.parentSession === sessionId)
          .map((header) => header.id)
        return { ids: ids.slice(0, CHILD_LIMIT), count: ids.length }
      } catch {
        return { ids: [], count: 0 }
      }
    }
  }

  return Object.fromEntries(
    Object.getOwnPropertyNames(SessionHostMetadataMethods.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => [name, SessionHostMetadataMethods.prototype[name]]),
  )
}
