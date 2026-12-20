/**
 * On-demand delete-confirmation component for @ybbmm/dsh-session-delete.
 *
 * It owns the target-specific confirmation and result states. Trash management
 * is a separate package-local chunk and is not fetched by the delete action.
 */
window.__ModuleLoader__.load({
  id: '@ybbmm/dsh-session-delete',
  chunk: 'client.delete-dialog.js',
  factory() {
    function createDeleteDialogComponent(shared) {
      const {
        React, adapter, NS, FALLBACK_DESCRIBE, FOCUSABLE_SELECTOR,
        PlainDialog, HostDialog, focusableElements, restoreFocus,
        describeFailure, describeActionFailure, survivingChildren, resolveMode,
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

      return DeleteConfirmForm
    }
    return { createDeleteDialogComponent }
  },
})
