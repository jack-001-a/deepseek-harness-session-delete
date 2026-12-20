/**
 * Lazy dialog UI for @ybbmm/dsh-session-delete.
 *
 * This package-local chunk is requested only when the confirmation overlay or
 * Trash manager is opened. Host RPC, slot registration, and lifecycle wiring
 * stay in client.js; this module owns the stateful dialog components.
 */
window.__ModuleLoader__.load({
  id: '@ybbmm/dsh-session-delete',
  chunk: 'client.dialogs.js',
  factory() {
    function createDialogComponents(shared) {
      const {
        React,
        adapter,
        NS,
        FALLBACK_DESCRIBE,
        FOCUSABLE_SELECTOR,
        PlainDialog,
        HostDialog,
        focusableElements,
        restoreFocus,
        describeFailure,
        describeActionFailure,
        survivingChildren,
        resolveMode,
      } = shared
      const h = React.createElement

        function DeleteConfirmForm({
          request,
          settleDelete,
          confirmDelete,
          confirmDeletePermanently,
          restoreSession,
          purgeSession,
          describeDeletion,
          t,
        }) {
          const [describeState, setDescribeState] = React.useState({ status: 'loading', info: undefined })
          const [deleting, setDeleting] = React.useState(false)
          const [error, setError] = React.useState(undefined)
          const [outcome, setOutcome] = React.useState(undefined)
          const [pendingAction, setPendingAction] = React.useState(undefined)
          const [actionResult, setActionResult] = React.useState(undefined)
          const [restored, setRestored] = React.useState(false)
          const [deleteFiles, setDeleteFiles] = React.useState(false)
          // State updates render asynchronously. This ref closes the gap between
          // the first click and the next render, preventing duplicate mutations
          // and an early dismissal while the Host is already working.
          const actionInFlightRef = React.useRef(false)
    
          React.useEffect(() => {
            // The mode decides the whole shape of the dialog, so it is asked for
            // once, when the dialog opens. A host that cannot answer is assumed
            // to delete permanently, which is the mode that asks for the most.
            let cancelled = false
            const answered =
              typeof describeDeletion === 'function'
                ? describeDeletion(request.sessionId)
                : Promise.reject(new Error('sessionDelete/describe is unavailable'))
            answered.then(
              (info) => {
                if (cancelled) return
                setDescribeState({ status: 'ready', info: info ?? FALLBACK_DESCRIBE })
              },
              () => {
                if (cancelled) return
                setDescribeState({ status: 'failed', info: FALLBACK_DESCRIBE })
              },
            )
            return () => {
              cancelled = true
            }
            // The describe answer is fetched exactly once per dialog.
          }, [])
    
          // While the answer is on its way the mode is still unknown, so the
          // dialog must not claim to know how the conversation will be removed.
          const loading = describeState.status === 'loading'
          const info = describeState.info ?? FALLBACK_DESCRIBE
          const mode = loading ? 'unknown' : resolveMode(info)
          const unsupported = !loading && (
            info.supported !== true || info.canLocate !== true || mode === 'unknown'
          )
          const busy = deleting || pendingAction !== undefined || actionInFlightRef.current
          // The element ids the dialog wires its text with; they are unique per
          // request so two dialogs can never point at each other's text.
          const idBase = `${NS}-${String(request.sessionId).replace(/[^A-Za-z0-9_-]/g, '-')}`
          const titleId = `${idBase}-title`
          const descriptionId = `${idBase}-description`
          const errorId = `${idBase}-error`
          const childrenId = `${idBase}-children`
          const filesWarningId = `${idBase}-files-warning`
          const canDeleteFiles = info.canDeleteChatFiles === true
          const requiresPermanentForFiles = deleteFiles && mode === 'trash'
          const describedBy = [
            loading ? undefined : descriptionId,
            error !== undefined ? errorId : undefined,
            !canDeleteFiles && !loading && !unsupported && outcome === undefined ? filesWarningId : undefined,
            requiresPermanentForFiles && !loading && !unsupported && outcome === undefined ? filesWarningId : undefined,
            outcome !== undefined ? childrenId : undefined,
          ]
            .filter(Boolean)
            .join(' ')
    
          const close = () => {
            // A request in flight must not be abandoned: the Host may already
            // have removed the conversation. Check the ref as well as rendered
            // state because a click can arrive before React commits the update.
            if (busy || actionInFlightRef.current) return
            restoreFocus(request.opener)
            settleDelete()
          }
    
          const onKeyDownCapture = (event) => {
            if (event.key !== 'Escape') return
            if (!busy && !actionInFlightRef.current) return
            // The host Modal closes on ESC; swallow the key while a request is
            // in flight so the dialog cannot vanish mid-deletion.
            event.preventDefault()
            event.stopPropagation()
          }
    
          const confirm = (permanent = false) => {
            if (busy || loading || unsupported || mode === 'unknown' || actionInFlightRef.current || outcome !== undefined) return
            if (deleteFiles && !canDeleteFiles) {
              setError(t('dialog.filesUnsupported'))
              return
            }
            if (deleteFiles && mode === 'trash' && !permanent) {
              setError(t('dialog.filesTrashRequiresPermanent'))
              return
            }
            const action = permanent ? confirmDeletePermanently : confirmDelete
            if (typeof action !== 'function') return
            actionInFlightRef.current = true
            setDeleting(true)
            setError(undefined)
            // Promise.resolve also captures synchronous throws from injected Host
            // adapters, keeping the dialog retryable instead of leaking an error.
            Promise.resolve()
              .then(() => action(request, deleteFiles))
              .then(
                (result) => {
                  actionInFlightRef.current = false
                  setDeleting(false)
                  setOutcome(result ?? {})
                },
                (failure) => {
                  actionInFlightRef.current = false
                  setDeleting(false)
                  setError(describeFailure(t, failure))
                },
              )
          }
    
          const restore = () => {
            if (busy || actionInFlightRef.current || typeof restoreSession !== 'function') return
            actionInFlightRef.current = true
            setPendingAction('restore')
            setActionResult(undefined)
            Promise.resolve()
              .then(() => restoreSession(request.sessionId))
              .then(
                (result) => {
                  actionInFlightRef.current = false
                  setPendingAction(undefined)
                  if (result?.restored === true) {
                    setRestored(true)
                    // Only an explicit false is a partial restore: an older Host
                    // that does not report the field has done its whole job.
                    setActionResult({
                      ok: result.reattached !== false,
                      key: result.reattached === false ? 'dialog.restoredPartial' : 'dialog.restored',
                    })
                    return
                  }
                  setActionResult({ ok: false, key: 'dialog.restoreFailed' })
                },
                (failure) => {
                  actionInFlightRef.current = false
                  setPendingAction(undefined)
                  setActionResult(undefined)
                  setError(describeActionFailure(t, failure, 'dialog.restoreFailed'))
                },
              )
          }
    
          const purge = () => {
            if (busy || actionInFlightRef.current || typeof purgeSession !== 'function') return
            actionInFlightRef.current = true
            setPendingAction('purge')
            setActionResult(undefined)
            Promise.resolve()
              .then(() => purgeSession(request.sessionId))
              .then(
                (result) => {
                  actionInFlightRef.current = false
                  setPendingAction(undefined)
                  if (result?.purged === true) {
                    setActionResult({ ok: true, key: 'dialog.purged' })
                    setOutcome((previous) => ({ ...(previous ?? {}), purged: true, trashed: false }))
                    return
                  }
                  setActionResult({ ok: false, key: 'dialog.purgeFailed' })
                },
                (failure) => {
                  actionInFlightRef.current = false
                  setPendingAction(undefined)
                  setActionResult(undefined)
                  setError(describeActionFailure(t, failure, 'dialog.purgeFailed'))
                },
              )
          }
    
          const effectiveMode = requiresPermanentForFiles ? 'permanent' : mode
          const titleKey = unsupported
            ? describeState.status === 'failed' ? 'dialog.title.describeFailed' : 'dialog.title.unsupported'
            : effectiveMode === 'trash' ? 'dialog.title.trash' : effectiveMode === 'permanent' ? 'dialog.title.permanent' : 'dialog.title'
          const descriptionKey = unsupported
            ? describeState.status === 'failed' ? 'dialog.description.describeFailed' : 'dialog.description.unsupported'
            : requiresPermanentForFiles ? 'dialog.description.permanentWithFiles'
              : effectiveMode === 'trash' ? 'dialog.description.trash' : effectiveMode === 'permanent' ? 'dialog.description.permanent' : 'dialog.description'
          const confirmKey = effectiveMode === 'trash' ? 'dialog.confirm.trash' : effectiveMode === 'permanent' ? 'dialog.confirm.permanent' : 'dialog.confirm'
          const pendingKey = effectiveMode === 'trash' ? 'dialog.pending.trash' : effectiveMode === 'permanent' ? 'dialog.pending.permanent' : 'dialog.pending'
    
          // A conversation that never reached the disk is deleted, but it was
          // never trashed either, so only the Host's own flag counts.
          const trashed = outcome !== undefined && outcome.trashed === true
          const purged = outcome !== undefined && outcome.purged === true
          const doneKey = trashed ? 'dialog.done.trash' : purged || mode === 'permanent' ? 'dialog.done.permanent' : 'dialog.done'
          const childCount = outcome === undefined ? 0 : survivingChildren(outcome)
    
          const body = []
          if (describeState.status === 'loading') {
            body.push(
              h('div', { role: 'status', className: 'dshSessionDelete_status', key: 'checking' }, t('dialog.checking')),
            )
          }
          if (mode === 'trash' && !deleteFiles && !unsupported && outcome === undefined) {
            body.push(h('div', { className: 'dshSessionDelete_note', key: 'trashNotice' }, t('dialog.trashNotice', { days: info.retentionDays })))
          }
          if (!loading && !unsupported && outcome === undefined) {
            if (canDeleteFiles) {
              // Cleanup is opt-in even when the Host supports it. The provider
              // must prove that every candidate is unreferenced before removal.
              body.push(
                h(
                  'label',
                  { className: 'dshSessionDelete_fileRow', key: 'filesOption' },
                  h('input', {
                    type: 'checkbox',
                    className: 'dshSessionDelete_fileCheckbox',
                    checked: deleteFiles,
                    disabled: busy,
                    onChange: (event) => {
                      setDeleteFiles(event.target.checked)
                      setError(undefined)
                    },
                  }),
                  h('span', null, t('dialog.filesCleanup')),
                ),
              )
            } else {
              // Do not present a non-functional checkbox. The conversation can
              // still be deleted while uploaded/generated attachment files remain.
              body.push(h('div', {
                id: filesWarningId,
                role: 'note',
                className: 'dshSessionDelete_fileWarning',
                key: 'filesRetained',
              }, t('dialog.filesRetained')))
            }
            if (requiresPermanentForFiles) {
              body.push(h('div', {
                id: filesWarningId,
                role: 'note',
                className: 'dshSessionDelete_fileWarning',
                key: 'filesPermanent',
              }, t('dialog.filesTrashRequiresPermanent')))
            }
          }
          if (deleting) {
            body.push(h('div', { role: 'status', className: 'dshSessionDelete_status', key: 'pending' }, t(pendingKey)))
          }
          if (pendingAction !== undefined) {
            body.push(
              h(
                'div',
                { role: 'status', className: 'dshSessionDelete_status', key: 'actionPending' },
                t(pendingAction === 'restore' ? 'dialog.restoring' : 'dialog.purging'),
              ),
            )
          }
          if (error !== undefined) {
            body.push(h('div', { id: errorId, role: 'alert', className: 'dshSessionDelete_error', key: 'error' }, error))
          }
          if (actionResult !== undefined) {
            body.push(
              h(
                'div',
                {
                  role: actionResult.ok ? 'status' : 'alert',
                  className: actionResult.ok ? 'dshSessionDelete_status' : 'dshSessionDelete_error',
                  key: 'actionResult',
                },
                t(actionResult.key),
              ),
            )
          }
          if (outcome !== undefined) {
            if (outcome.fileCleanup !== undefined) {
              const cleanup = outcome.fileCleanup
              const removed = (Number(cleanup.removedFiles) || 0) + (Number(cleanup.removedImages) || 0)
                + (Number(cleanup.removedWorkspaceFiles) || 0)
              body.push(h('div', {
                role: 'note',
                className: 'dshSessionDelete_note',
                key: 'fileCleanupResult',
              }, t('dialog.filesCleanupSummary', {
                removed,
                shared: (Number(cleanup.retainedShared) || 0) + (Number(cleanup.retainedSharedWorkspaceFiles) || 0),
                unsafe: (Number(cleanup.retainedUnsafe) || 0) + (Number(cleanup.retainedUnsafeWorkspaceFiles) || 0),
              })))
            }
            // The outcome line and the follow-up line would otherwise repeat each
            // other, so the newer one wins.
            if (actionResult === undefined) {
              body.push(h('div', { role: 'status', className: 'dshSessionDelete_status', key: 'done' }, t(doneKey)))
            }
            if (childCount > 0) {
              body.push(
                h(
                  'div',
                  { id: childrenId, className: 'dshSessionDelete_note', key: 'children' },
                  t('dialog.children', { count: childCount }),
                ),
              )
            }
          }
    
          const footer = []
          if (outcome === undefined) {
            if (unsupported) {
              footer.push(h(adapter.Button, { variant: 'outline', onClick: close }, t('dialog.close')))
            } else {
              footer.push(
                h(
                  adapter.Button,
                  {
                    variant: 'ghost',
                    className: 'dshSessionDelete_cancelButton',
                    disabled: busy,
                    'data-modal-autofocus': 'true',
                    'data-session-delete-autofocus': 'true',
                    onClick: close,
                  },
                  t('dialog.cancel'),
                ),
              )
              if (!loading) {
                if (mode === 'trash') {
                  footer.push(h(adapter.Button, {
                    variant: 'outline',
                    className: 'dshSessionDelete_trashButton dshSessionDelete_confirmButton',
                    disabled: busy || deleteFiles,
                    'aria-describedby': describedBy,
                    onClick: () => confirm(false),
                  }, t('dialog.confirm.trash')))
                  footer.push(h(adapter.Button, {
                    variant: 'outline',
                    className: 'dshSessionDelete_deleteChatButton',
                    disabled: busy,
                    'aria-describedby': describedBy,
                    onClick: () => confirm(true),
                  }, t(deleteFiles ? 'dialog.confirm.permanentWithFiles' : 'dialog.confirm.permanent')))
                } else {
                  footer.push(h(adapter.Button, {
                    variant: 'outline',
                    className: 'dshSessionDelete_deleteChatButton dshSessionDelete_confirmButton',
                    disabled: busy,
                    'aria-describedby': describedBy,
                    onClick: () => confirm(false),
                  }, t(deleteFiles ? 'dialog.confirm.permanentWithFiles' : confirmKey)))
                }
              }
            }
          } else {
            footer.push(h(adapter.Button, { variant: 'outline', onClick: close }, t('dialog.close')))
            if (trashed && !restored && !purged && info.canRestore === true) {
              footer.push(
                h(
                  adapter.Button,
                  { variant: 'outline', disabled: busy, onClick: restore, key: 'restore' },
                  t('dialog.restore'),
                ),
              )
            }
            if (trashed && !restored && !purged) {
              footer.push(
                h(
                  adapter.Button,
                  {
                    variant: 'outline',
                    className: 'dshSessionDelete_deleteAction dshSessionDelete_deleteAction--permanent',
                    disabled: busy,
                    onClick: purge,
                    key: 'purge',
                  },
                  t('dialog.purge'),
                ),
              )
            }
          }
    
          const dialogProps = {
            title: t(titleKey),
            titleId,
            // While the mode is still on its way the dialog must not claim to
            // know how the conversation will be removed, so it shows no
            // description yet and only reports that it is checking.
            description: loading
              ? undefined
              : t(descriptionKey, { title: request.displayTitle, days: info.retentionDays }),
            descriptionId,
            describedBy,
            busy,
            closeLabel: t('dialog.close'),
            onClose: close,
            onKeyDownCapture,
            children: h(
              'div',
              {
                className: 'dshSessionDelete_body',
                'aria-busy': busy === true ? 'true' : undefined,
              },
              body,
            ),
            footer: h('div', { className: 'dshSessionDelete_modalActions' }, footer),
          }
    
          return h(adapter.Modal === undefined ? PlainDialog : HostDialog, dialogProps)
        }
    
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
    
          const refresh = () => {
            setLoading(true)
            setLoadError(undefined)
            return Promise.resolve()
              .then(() => listTrash())
              .then((result) => {
                if (!Array.isArray(result?.entries)) {
                  throw new Error('sessionDelete/listTrash returned an invalid entry list')
                }
                setEntries(result.entries)
                setSelectedSessionIds((current) => current.filter((sessionId) =>
                  result.entries.some((entry) => entry.sessionId === sessionId),
                ))
                updateTrashCount(result.entries.length)
              })
              .catch((failure) => {
                setLoadError(describeActionFailure(t, failure, 'trash.loadFailed'))
              })
              .finally(() => setLoading(false))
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
            if (actionInFlightRef.current) return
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
            if (actionInFlightRef.current || purgeConfirmation !== entry.sessionId) return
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
            if (actionInFlightRef.current) return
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

      return Object.freeze({ DeleteConfirmForm, TrashManagerDialog })
    }

    return { createDialogComponents }
  },
})
