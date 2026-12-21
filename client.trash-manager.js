/**
 * On-demand Trash manager component for @ybbmm/dsh-session-delete.
 *
 * Bulk selection, restore/purge confirmation and Trash inventory loading are
 * isolated from the more frequently used delete-confirmation surface.
 */
window.__ModuleLoader__.load({
  id: '@ybbmm/dsh-session-delete',
  chunk: 'client.trash-manager.js',
  factory() {
    function createTrashManagerComponent(shared) {
      const {
        React, adapter, FOCUSABLE_SELECTOR, focusableElements,
        restoreFocus, describeActionFailure,
      } = shared
      const h = React.createElement

      /**
      * Format one deletion timestamp without trusting it as display text.
      * Invalid or absent dates fall back to a localized placeholder; filesystem
      * paths from the manifest are never shown.
      */
      function formatTrashDate(value, t) {
      if (typeof value !== 'string' || value.length === 0) return t('trash.unknownDate')
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? t('trash.unknownDate') : date.toLocaleString()
      }
      
      /**
      * Calculate when one Trash entry becomes eligible for the Host retention sweep.
      * The Host uses a fixed 24-hour day duration, so the display mirrors its cutoff.
      */
      function trashExpiryTimestamp(deletedAt, retentionDays) {
      if (typeof deletedAt !== 'string' || deletedAt.length === 0) return undefined
      if (!Number.isSafeInteger(retentionDays) || retentionDays < 0) return undefined
      const deletedAtMs = Date.parse(deletedAt)
      if (!Number.isFinite(deletedAtMs)) return undefined
      const expiryMs = deletedAtMs + retentionDays * 24 * 60 * 60 * 1000
      if (!Number.isFinite(expiryMs)) return undefined
      const expiryDate = new Date(expiryMs)
      if (!Number.isFinite(expiryDate.getTime())) return undefined
      return expiryDate.toISOString()
      }
      
      function TrashManagerDialog({ opener, settleTrashManager, listTrash, restoreSession, purgeSession, describeDeletion, updateTrashCount, t }) {
      const [entries, setEntries] = React.useState([])
      const [loading, setLoading] = React.useState(true)
      const [loadError, setLoadError] = React.useState(undefined)
      const [actionError, setActionError] = React.useState(undefined)
      const [notice, setNotice] = React.useState(undefined)
      const [query, setQuery] = React.useState('')
      const [busySessionId, setBusySessionId] = React.useState(undefined)
      const [confirmSessionId, setConfirmSessionId] = React.useState(undefined)
      const [purgeConfirmation, setPurgeConfirmation] = React.useState('')
      const [selectedSessionIds, setSelectedSessionIds] = React.useState([])
      const [confirmBulkPurge, setConfirmBulkPurge] = React.useState(false)
      const [bulkBusy, setBulkBusy] = React.useState(false)
      const [bulkProgress, setBulkProgress] = React.useState(undefined)
      // State commits on a later render. Lock synchronously so two clicks in
      // the same event turn cannot dispatch duplicate Restore/Purge mutations.
      const actionInFlightRef = React.useRef(false)
      // A bulk cancel stops only the next item; the in-flight Host transaction settles first.
      const bulkCancelRef = React.useRef(false)
      const rootRef = React.useRef(null)
      
      // A refresh invalidates confirmations tied to the previous inventory.
      // Share one listing for same-turn clicks before disabled state renders.
      const refreshInFlightRef = React.useRef(null)
      const refresh = () => {
      if (refreshInFlightRef.current !== null) return refreshInFlightRef.current
      setLoading(true)
      setLoadError(undefined)
      setConfirmSessionId(undefined)
      setPurgeConfirmation('')
      setConfirmBulkPurge(false)
      const pending = Promise.resolve()
      .then(() => listTrash())
      .then((result) => {
      if (!Array.isArray(result?.entries)) {
      throw new Error('sessionDelete/listTrash returned an invalid entry list')
      }
      const ids = new Set(result.entries.map((entry) => entry.sessionId))
      setEntries(result.entries)
      setSelectedSessionIds((current) => current.filter((sessionId) => ids.has(sessionId)))
      updateTrashCount(result.entries.length)
      })
      .catch((failure) => {
      // Retain the last known sidebar count, but never offer mutations using
      // stale rows when the Host could not confirm their current state.
      setEntries([])
      setSelectedSessionIds([])
      setLoadError(describeActionFailure(t, failure, 'trash.loadFailed'))
      })
      .finally(() => {
      refreshInFlightRef.current = null
      setLoading(false)
      })
      refreshInFlightRef.current = pending
      return pending
      }
      
      const [retentionDays, setRetentionDays] = React.useState(7)
      React.useEffect(() => {
      refresh()
      Promise.resolve()
      .then(() => describeDeletion())
      .then((info) => {
      if (Number.isSafeInteger(info?.retentionDays) && info.retentionDays >= 0) {
      setRetentionDays(info.retentionDays)
      }
      })
      .catch(() => {})
      }, [])
      
      React.useEffect(() => {
      const root = rootRef.current
      if (!root) return
      const marked = root.querySelector('[data-session-delete-autofocus]')
      const target = marked && marked.matches(FOCUSABLE_SELECTOR)
      ? marked
      : focusableElements(root)[0] ?? root
      if (typeof target.focus === 'function') target.focus()
      }, [])
      
      const close = () => {
      if (actionInFlightRef.current || busySessionId !== undefined || bulkBusy) return
      restoreFocus(opener)
      settleTrashManager()
      }
      const onKeyDown = (event) => {
      if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
      }
      if (event.key !== 'Tab') return
      const root = rootRef.current
      const focusables = focusableElements(root)
      if (focusables.length === 0) {
      event.preventDefault()
      if (typeof root?.focus === 'function') root.focus()
      return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = root?.ownerDocument?.activeElement
      const outside = active === undefined || !root.contains(active)
      if (event.shiftKey && (active === first || outside)) {
      event.preventDefault()
      last.focus()
      } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault()
      first.focus()
      }
      }
      const runRestore = (entry) => {
      if (actionInFlightRef.current || refreshInFlightRef.current !== null) return
      actionInFlightRef.current = true
      setBusySessionId(entry.sessionId)
      setActionError(undefined)
      setNotice(undefined)
      Promise.resolve()
      .then(() => restoreSession(entry.sessionId))
      .then((outcome) => {
      // A resolved transport is not proof that the Host completed the
      // mutation. Match the stricter contract used by the confirmation
      // dialog so an empty/legacy response is never announced as success.
      if (outcome?.restored !== true) {
      setActionError(t('trash.actionFailed'))
      return
      }
      setNotice(outcome.needsRestart === true || outcome.reattached === false
      ? t('trash.restoredPartial')
      : t('trash.restored'))
      setConfirmSessionId(undefined)
      return refresh()
      })
      .catch((failure) => {
      setActionError(describeActionFailure(t, failure, 'trash.actionFailed'))
      })
      .finally(() => {
      actionInFlightRef.current = false
      setBusySessionId(undefined)
      })
      }
      const runPurge = (entry) => {
      if (actionInFlightRef.current || refreshInFlightRef.current !== null || purgeConfirmation !== entry.sessionId) return
      actionInFlightRef.current = true
      setBusySessionId(entry.sessionId)
      setActionError(undefined)
      setNotice(undefined)
      Promise.resolve()
      .then(() => purgeSession(entry.sessionId))
      .then((outcome) => {
      if (outcome?.purged !== true) {
      setActionError(t('trash.actionFailed'))
      return
      }
      setNotice(t('trash.purged'))
      setConfirmSessionId(undefined)
      setPurgeConfirmation('')
      return refresh()
      })
      .catch((failure) => {
      setActionError(describeActionFailure(t, failure, 'trash.actionFailed'))
      })
      .finally(() => {
      actionInFlightRef.current = false
      setBusySessionId(undefined)
      })
      }
      
      const runBulkAction = (kind) => {
      if (actionInFlightRef.current || refreshInFlightRef.current !== null) return
      const targets = kind === 'purge'
      ? selectedEntries.filter((entry) => entry.restoreState !== 'accounting-pending')
      : selectedEntries
      if (targets.length === 0) return
      if (kind === 'purge' && !confirmBulkPurge) {
      setConfirmBulkPurge(true)
      setActionError(undefined)
      return
      }
      
      actionInFlightRef.current = true
      bulkCancelRef.current = false
      setBulkBusy(true)
      setBulkProgress({ completed: 0, total: targets.length, cancelRequested: false })
      setActionError(undefined)
      setNotice(undefined)
      Promise.resolve()
      .then(async () => {
      const succeeded = []
      const partialRestoreIds = []
      let failed = 0
      let partialRestores = 0
      let processed = 0
      let cancelled = false
      for (let index = 0; index < targets.length; index += 1) {
      if (bulkCancelRef.current) {
      cancelled = true
      break
      }
      const entry = targets[index]
      try {
      const outcome = kind === 'restore'
      ? await restoreSession(entry.sessionId)
      : await purgeSession(entry.sessionId)
      const completed = kind === 'restore'
      ? outcome?.restored === true
      : outcome?.purged === true
      if (completed) {
      succeeded.push(entry.sessionId)
      if (kind === 'restore' && (outcome.needsRestart === true || outcome.reattached === false)) {
      partialRestores += 1
      partialRestoreIds.push(entry.sessionId)
      }
      } else {
      failed += 1
      }
      } catch {
      failed += 1
      }
      processed = index + 1
      setBulkProgress({ completed: processed, total: targets.length, cancelRequested: bulkCancelRef.current })
      }
      if (bulkCancelRef.current && processed < targets.length) cancelled = true
      
      const completedIds = succeeded.filter((sessionId) => !partialRestoreIds.includes(sessionId))
      setSelectedSessionIds((current) => current.filter((sessionId) => !completedIds.includes(sessionId)))
      setConfirmBulkPurge(false)
      if (cancelled) {
      setNotice(t('trash.bulkCancelled', {
      completed: completedIds.length,
      remaining: targets.length - completedIds.length,
      failed,
      }))
      } else if (failed > 0) {
      setActionError(t('trash.bulkPartial', { completed: succeeded.length, failed }))
      } else if (kind === 'restore' && partialRestores > 0) {
      setNotice(t('trash.bulkRestoredPartial', { count: succeeded.length, partial: partialRestores }))
      } else {
      setNotice(t(kind === 'restore' ? 'trash.bulkRestored' : 'trash.bulkPurged', { count: succeeded.length }))
      }
      return refresh()
      })
      .catch((failure) => {
      setActionError(describeActionFailure(t, failure, 'trash.actionFailed'))
      })
      .finally(() => {
      actionInFlightRef.current = false
      bulkCancelRef.current = false
      setBulkBusy(false)
      setBulkProgress(undefined)
      })
      }
      
      const normalizedQuery = query.trim().toLocaleLowerCase()
      const visibleEntries = entries.filter((entry) => {
      const name = typeof entry.displayTitle === 'string' ? entry.displayTitle : ''
      const id = typeof entry.sessionId === 'string' ? entry.sessionId : ''
      return name.toLocaleLowerCase().includes(normalizedQuery) || id.toLocaleLowerCase().includes(normalizedQuery)
      })
      const selectedIdSet = new Set(selectedSessionIds)
      const selectedEntries = entries.filter((entry) => selectedIdSet.has(entry.sessionId))
      const eligibleSelectedEntries = selectedEntries.filter((entry) => entry.restoreState !== 'accounting-pending')
      const visibleIds = new Set(visibleEntries.map((entry) => entry.sessionId))
      const allVisibleSelected = visibleEntries.length > 0 && visibleEntries.every((entry) => selectedIdSet.has(entry.sessionId))
      const busy = loading || busySessionId !== undefined || bulkBusy
      const body = []
      body.push(
      h(
      'div',
      { className: 'dshSessionDelete_trashToolbar', key: 'toolbar' },
      h('input', {
      type: 'search',
      className: 'dshSessionDelete_trashSearch',
      placeholder: t('trash.search'),
      'aria-label': t('trash.search'),
      value: query,
      disabled: busy,
      onChange: (event) => {
      setQuery(event.target.value)
      setSelectedSessionIds([])
      setConfirmSessionId(undefined)
      setPurgeConfirmation('')
      setConfirmBulkPurge(false)
      },
      }),
      h(adapter.Button, {
      type: 'button',
      variant: 'outline',
      size: 'small',
      disabled: busy,
      onClick: refresh,
      }, t('trash.refresh')),
      ),
      )
      if (!loading && entries.length > 0) {
      const bulkControls = []
      if (selectedEntries.length > 0) {
      bulkControls.push(h(adapter.Button, {
      key: 'restoreSelected',
      type: 'button',
      variant: 'outline',
      size: 'small',
      disabled: busy,
      onClick: () => runBulkAction('restore'),
      }, t('trash.restoreSelected', { count: selectedEntries.length })))
      if (eligibleSelectedEntries.length > 0 && !confirmBulkPurge) {
      bulkControls.push(h(adapter.Button, {
      key: 'purgeSelected',
      type: 'button',
      variant: 'outline',
      size: 'small',
      className: 'dshSessionDelete_deleteAction',
      disabled: busy,
      onClick: () => {
      setConfirmBulkPurge(true)
      setActionError(undefined)
      },
      }, t('trash.purgeSelected', { count: eligibleSelectedEntries.length })))
      }
      if (confirmBulkPurge && eligibleSelectedEntries.length > 0) {
      bulkControls.push(h('div', {
      key: 'confirmBulkPurge',
      className: 'dshSessionDelete_trashConfirm',
      },
      h('div', { className: 'dshSessionDelete_warning' }, t('trash.bulkConfirmHint', { count: eligibleSelectedEntries.length })),
      h('div', { className: 'dshSessionDelete_trashActions' },
      h(adapter.Button, {
      type: 'button',
      variant: 'outline',
      size: 'small',
      disabled: busy,
      onClick: () => setConfirmBulkPurge(false),
      }, t('trash.cancel')),
      h(adapter.Button, {
      type: 'button',
      variant: 'outline',
      size: 'small',
      className: 'dshSessionDelete_deleteAction--permanent',
      disabled: busy,
      onClick: () => runBulkAction('purge'),
      }, t('trash.bulkConfirm', { count: eligibleSelectedEntries.length })),
      )))
      }
      }
      body.push(h('div', { className: 'dshSessionDelete_trashBulkToolbar', key: 'bulkToolbar' },
      h('label', { className: 'dshSessionDelete_trashSelection' },
      h('input', {
      type: 'checkbox',
      className: 'dshSessionDelete_fileCheckbox',
      checked: allVisibleSelected,
      disabled: busy || visibleEntries.length === 0,
      'aria-label': t('trash.selectVisible'),
      onChange: (event) => {
      const checked = event.target.checked
      setSelectedSessionIds((current) => checked
      ? [...new Set([...current, ...visibleIds])]
      : current.filter((sessionId) => !visibleIds.has(sessionId)))
      setConfirmSessionId(undefined)
      setPurgeConfirmation('')
      setConfirmBulkPurge(false)
      },
      }),
      h('span', null, t('trash.selectVisible')),
      ),
      h('span', { className: 'dshSessionDelete_trashSelectionCount' }, t('trash.selected', { count: selectedEntries.length })),
      bulkControls,
      bulkProgress !== undefined
      ? h('span', { className: 'dshSessionDelete_trashManagerStatus', role: 'status' }, t('trash.bulkProgress', bulkProgress))
      : null,
      bulkProgress !== undefined && !bulkProgress.cancelRequested
      ? h(adapter.Button, {
      type: 'button',
      variant: 'outline',
      size: 'small',
      onClick: () => {
      bulkCancelRef.current = true
      setBulkProgress((current) => current === undefined ? current : { ...current, cancelRequested: true })
      },
      }, t('trash.cancelBulk'))
      : bulkProgress?.cancelRequested === true
      ? h('span', { className: 'dshSessionDelete_trashManagerStatus' }, t('trash.bulkStopping'))
      : null,
      ))
      }
      if (loading) {
      body.push(h('div', { role: 'status', className: 'dshSessionDelete_trashManagerStatus', key: 'loading' }, t('trash.loading')))
      } else if (loadError !== undefined) {
      // The error below replaces an empty-state claim: an unreadable Trash
      // must never be presented as an empty one.
      } else if (entries.length === 0) {
      body.push(h('div', { className: 'dshSessionDelete_trashManagerStatus', key: 'empty' }, t('trash.empty')))
      } else if (visibleEntries.length === 0) {
      body.push(h('div', { className: 'dshSessionDelete_trashManagerStatus', key: 'noMatches' }, t('trash.noMatches')))
      } else {
      body.push(
      h(
      'div',
      { className: 'dshSessionDelete_trashList', key: 'entries', role: 'list', 'aria-label': t('trash.title') },
      visibleEntries.map((entry) => {
      const pendingRestore = entry.restoreState === 'accounting-pending'
      const confirming = confirmSessionId === entry.sessionId
      const rowBusy = busySessionId === entry.sessionId
      const expiry = trashExpiryTimestamp(entry.deletedAt, retentionDays)
      const actions = [
      h(adapter.Button, {
      key: 'restore',
      type: 'button',
      variant: 'outline',
      size: 'small',
      disabled: busy,
      onClick: () => runRestore(entry),
      }, t(pendingRestore ? 'trash.finishRestore' : 'trash.restore')),
      ]
      if (!pendingRestore && !confirming) {
      actions.push(h(adapter.Button, {
      key: 'purge',
      type: 'button',
      variant: 'outline',
      size: 'small',
      className: 'dshSessionDelete_deleteAction',
      disabled: busy,
      onClick: () => {
      setConfirmSessionId(entry.sessionId)
      setPurgeConfirmation('')
      setActionError(undefined)
      },
      }, t('trash.purge')))
      }
      const confirm = confirming
      ? h(
      'div',
      { className: 'dshSessionDelete_trashConfirm', key: 'confirm' },
      h('div', { className: 'dshSessionDelete_warning' }, t('trash.confirmPurgeHint')),
      h('label', { className: 'dshSessionDelete_trashConfirmField' },
      h('span', null, t('trash.typeSessionId', { sessionId: entry.sessionId })),
      h('input', {
      type: 'text',
      className: 'dshSessionDelete_input',
      value: purgeConfirmation,
      autoFocus: true,
      autoComplete: 'off',
      autoCapitalize: 'off',
      spellCheck: false,
      'aria-label': t('trash.confirmSessionId'),
      onChange: (event) => setPurgeConfirmation(event.target.value),
      }),
      ),
      h('div', { className: 'dshSessionDelete_trashActions' },
      h(adapter.Button, {
      type: 'button',
      variant: 'outline',
      size: 'small',
      disabled: busy,
      onClick: () => {
      setConfirmSessionId(undefined)
      setPurgeConfirmation('')
      },
      }, t('trash.cancel')),
      h(adapter.Button, {
      type: 'button',
      variant: 'outline',
      size: 'small',
      className: 'dshSessionDelete_deleteAction--permanent',
      disabled: busy || purgeConfirmation !== entry.sessionId,
      onClick: () => runPurge(entry),
      }, t('trash.confirm')),
      ),
      )
      : null
      return h(
      'div',
      { className: 'dshSessionDelete_trashItem', key: entry.trashId, role: 'listitem' },
      h(
      'div',
      { className: 'dshSessionDelete_trashItemHeader' },
      h('input', {
      type: 'checkbox',
      className: 'dshSessionDelete_fileCheckbox',
      checked: selectedIdSet.has(entry.sessionId),
      disabled: busy,
      'aria-label': t('trash.selectEntry', {
      title: typeof entry.displayTitle === 'string' && entry.displayTitle.length > 0
      ? entry.displayTitle
      : entry.sessionId,
      }),
      onChange: (event) => {
      setSelectedSessionIds((current) => event.target.checked
      ? [...new Set([...current, entry.sessionId])]
      : current.filter((sessionId) => sessionId !== entry.sessionId))
      setConfirmSessionId(undefined)
      setPurgeConfirmation('')
      setConfirmBulkPurge(false)
      },
      }),
      h('div', {
      className: 'dshSessionDelete_trashTitle',
      title: typeof entry.displayTitle === 'string' && entry.displayTitle.length > 0
      ? entry.displayTitle
      : entry.sessionId,
      }, typeof entry.displayTitle === 'string' && entry.displayTitle.length > 0
      ? entry.displayTitle
      : entry.sessionId),
      h('div', { className: 'dshSessionDelete_trashMeta' },
      h('time', {
      className: 'dshSessionDelete_trashDate',
      dateTime: entry.deletedAt || undefined,
      title: entry.deletedAt || undefined,
      }, t('trash.deletedAt', { date: formatTrashDate(entry.deletedAt, t) })),
      h('time', {
      className: 'dshSessionDelete_trashExpiry',
      dateTime: expiry,
      title: expiry,
      }, expiry === undefined
      ? t('trash.expiryUnknown')
      : t('trash.eligibleAt', { date: formatTrashDate(expiry, t) })),
      ),
      ),
      pendingRestore
      ? h('div', { className: 'dshSessionDelete_trashState', role: 'status' }, t('trash.pendingRestore'))
      : null,
      h('div', { className: 'dshSessionDelete_trashActions' }, actions),
      confirm,
      rowBusy ? h('div', { className: 'dshSessionDelete_trashManagerStatus', role: 'status' }, t('dialog.pending')) : null,
      )
      }),
      ),
      )
      }
      if (loadError !== undefined) {
      body.push(h('div', { role: 'alert', className: 'dshSessionDelete_error', key: 'loadError' }, loadError))
      }
      if (actionError !== undefined) {
      body.push(h('div', { role: 'alert', className: 'dshSessionDelete_error', key: 'actionError' }, actionError))
      }
      if (notice !== undefined) {
      body.push(h('div', { role: 'status', className: 'dshSessionDelete_status', key: 'notice' }, notice))
      }
      
      return h(
      'div',
      {
      ref: rootRef,
      tabIndex: -1,
      className: 'dshSessionDelete_trashPage',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'dshSessionDelete_trashTitle',
      'aria-describedby': 'dshSessionDelete_trashDescription',
      'aria-busy': busy ? 'true' : undefined,
      onClose: close,
      onKeyDown,
      },
      h(
      'header',
      { className: 'dshSessionDelete_trashPageHeader' },
      h(
      'div',
      { className: 'dshSessionDelete_trashPageHeading' },
      h(
      'div',
      { className: 'dshSessionDelete_trashPageTitleRow' },
      h('h1', { id: 'dshSessionDelete_trashTitle', className: 'dshSessionDelete_trashPageTitle' }, t('trash.title')),
      !loading && loadError === undefined
      ? h('span', { className: 'dshSessionDelete_trashCount', 'aria-label': t('trash.count', { count: entries.length }) }, t('trash.count', { count: entries.length }))
      : null,
      ),
      h('p', { id: 'dshSessionDelete_trashDescription', className: 'dshSessionDelete_trashPageDescription' }, t('trash.description', { days: retentionDays })),
      ),
      h(adapter.Button, { type: 'button', variant: 'outline', disabled: busy, onClick: close }, t('trash.close')),
      ),
      h(
      'section',
      { className: 'dshSessionDelete_trashPageContent', 'aria-label': t('trash.title') },
      h('div', { className: 'dshSessionDelete_body', 'aria-busy': busy ? 'true' : undefined }, body),
      ),
      )
      }

      return TrashManagerDialog
    }
    return { createTrashManagerComponent }
  },
})
