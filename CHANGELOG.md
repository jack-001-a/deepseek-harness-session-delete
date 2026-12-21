# Changelog

All notable changes to `@ybbmm/dsh-session-delete` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Hide Trash mutation controls after a failed inventory refresh, reset confirmations on refresh, and coalesce duplicate refresh clicks.

### Security

- Pin both CodeQL workflow steps to the same immutable 4.39.7 commit, including the upstream token-exposure security fix.
- Group CodeQL Action Dependabot updates so initialization and analysis cannot drift to different releases.

### Changed

- Split delete confirmation and Trash manager into independent on-demand `client.delete-dialog.js` and `client.trash-manager.js` chunks; opening one surface no longer downloads the other, and failed chunk loads remain fail-closed.

- Split attachment cleanup into bounded reference inventory, upload/workspace ownership tracking, and the existing cross-Session cleanup transaction; preserve the `attachment-cleanup.js` import surface and fail-closed deletion checks.

- Extract retention bounds, post-purge attachment-owner notification, projection-cache cleanup and capped child-session enumeration into session-host-metadata.js; preserve Host prototype behavior and fail-soft cleanup semantics.
- Extract Host owner-service capture, public AgentHandle observation and fail-closed live Agent/Session teardown into session-agent-lifecycle.js; preserve SessionController owner binding and ordered lifecycle semantics.
- Extract Session capability reporting and attachment-cleanup preflight into session-capabilities.js; preserve Host capability checks and the existing locked cleanup transaction.
- Extract standard and permanent Session deletion transaction entrypoints and commit orchestration into session-delete-transactions.js; preserve Host lifecycle ordering and fail-soft post-commit cleanup.
- Extract Trash restore/purge transaction orchestration, interrupted-move recovery, and pending-restore handling into session-trash-transactions.js; preserve Session locking, Host prototype methods, and existing commit order.
- Extract workspace membership/order/pin/archive capture and replay plus restored-session notifications into session-workspace-accounting.js; preserve Host transaction ordering and fail-soft behavior.
- Split Session artifact handling into provider-path/Trash-root trust validation in session-artifact-locator.js and physical filesystem mutations in session-artifact-operations.js; preserve session-artifacts.js as the Host prototype method facade and keep transaction ordering, workspace accounting and Remote behavior unchanged.
- Extract startup Trash/restore reconciliation and bounded retention sweeping into session-trash-maintenance.js, preserving the existing Host transaction calls and audit behavior.
- Extract Trash manifest scanning, interrupted-move recovery and in-memory Trash index maintenance into session-trash-index.js, keeping mutation transactions and startup recovery orchestration on the Host service.
- Extract bounded filesystem reads, canonical path checks, Trash path validation, atomic metadata replacement and artifact-tree identity comparison into session-filesystem.js.
- Extract metadata-only audit append/read/trim behavior and its path-safety checks from the Host service into session-audit.js; keep the existing Host prototype API and fail-soft semantics.
- Extract cross-process lock coordination and native Session write-handle management from the Host service into a dedicated runtime module; preserve the Host method contract and include every runtime module in syntax/package checks.
- Require the DSH 0.3 public `SessionPersistence.stat().location` and `config.root` contract; remove the obsolete 0.2 `locate()` and top-level `root` fallbacks.
- Require the structured `contextMenus` service and remove the legacy React Session-menu Slot and its unused menu-item adapter.
- Restrict runtime compatibility and real Harness integration CI to the pinned DSH 0.3.0-rc.4 baseline; align package, CI and publish Node.js engines with the upstream runtime.
- Give each real Harness Web UI matrix lane a version-specific artifact name to avoid cross-version upload collisions.
- Capture public AgentHandle values from `agents.create`, `resume` and `createFromData`; use the exact owner disposer for live deletion instead of removing Agents through private registry internals.

### Added

- Add an opt-in, permanent-only cleanup path for verified local-provider image/file attachments and Session-created Harness workspace files; keep shared or unverifiable data and expose cleanup counts in the result/audit trail.

- Add a dependency-free `npm run test:coverage` command using Node's built-in coverage instrumentation, and run coverage reporting in the supported CI matrix (Windows/Node.js 26 uses the uninstrumented test command due to an upstream empty-coverage-file failure).


- Add unit coverage for the required `stat().location` and `config.root` persistence contract, including missing-snapshot and missing-location refusal paths.
- Pin the two-process persistence and real Web/Chromium UI lanes to the current DSH 0.3.0-rc.4 baseline.

### Fixed

- Make the attachment-cleanup capability query Session-aware: hide the file-cleanup option when another Session has a live Agent or an upload is pending, while preserving the locked Host-side recheck.
- Retry the Windows `EPERM` lock-directory collision when the competing process has already released the path before `lstat`; persistent permission errors still fail closed through the bounded lock timeout.
- Advertise chat-file cleanup only while the Trash inventory is empty; the Host still rechecks under the per-session operation lock so concurrent Trash mutations cannot turn the UI option into a misleading promise.
- Resolve the root Host SessionController before the plugin's scope-specific injected view, then use active and non-strict Cordis lookups and retry binding at Host readiness and before live disposal so the Web Host's actual AgentRegistry owns AgentHandle capture.
- Dispose live Agents through their captured public `AgentHandle` and fail closed when a pre-existing Agent has no available owner handle, preserving the Session and artifact instead of leaking its loop, scope or persistence writer.
- Record actual filesystem-removal attempt counts in bounded audit metadata, including failed permanent deletes, manual purges and retention sweeps; test the full retry count.
- Mark successful deletions as partial in the audit trail when workspace, projection-cache or supported attachment-owner cleanup remains incomplete; distinguish an absent optional Host callback from a callback failure. Also keep stored-session deletion successful when its removal event listener throws, and audit that notification failure as partial.

### Added

- Show when each trashed conversation becomes eligible for retention cleanup, using the same fixed 24-hour day calculation as the Host sweep; cover the timestamp in client tests.
- Require the exact full Session id before a single-item Trash purge, and keep the destructive action disabled for mismatches; bulk purge retains its separate count-based confirmation.
- Extend the two-process real-Harness persistence matrix to the pinned 0.2.3-alpha.4 release.
- Cover failed retention-sweep purges with a regression test that verifies retryable Trash state and the actual removal-attempt count in audit metadata.
- Extend the Chromium visual contract to cover desktop and mobile Trash layout geometry, metadata stacking, and horizontal overflow; publish the additional screenshots from CI.

### Changed

- Refresh the Trash manager layout with a wider content column, clearer count/search/bulk-action hierarchy, responsive conversation rows, and improved mobile spacing.

### Fixed

- Verify that the target path is actually absent after a filesystem removal resolves; fail closed if it remains or cannot be checked, and report the actual number of removal attempts.
- Assert resolved CSS Grid column counts in Chromium instead of matching authored `minmax()` syntax against computed pixel values.
- Render an unavailable-cleanup-date fallback for timestamps outside JavaScript's representable Date range instead of allowing a UI exception.

- Retain the identity-bearing Restore marker when accounting-pending metadata cannot be persisted, preserving safe retries after a partial restore.
- Pin the restored artifact's filesystem identity in durable recovery metadata, refusing accounting retries after the target is replaced.
- Treat dangling symbolic links as existing filesystem entries so Trash and Restore preserve them instead of silently skipping them.
- Escape Windows-reserved device basenames when deriving Trash directory names, including session IDs with extensions.
- Validate local workflow action paths instead of exempting them from the supply-chain checker.
- Reject unsafe npm export paths and require every public export to be covered by the package archive allowlist.

### Added

- Add unit-tested workflow action reference validation, including immutable SHA checks for directory-qualified actions and safe repository-local action paths.
- Expand CodeQL analysis to the security-extended query suite.

### Added

- Extend dependency-free checks to validate package exports and published files, English/Chinese metadata parity, explicit workflow permissions, and full-SHA pinning for external GitHub Actions.

### Fixed

- Accept directory-qualified GitHub Action paths while continuing to require a full 40-character commit SHA.

## [0.9.0] — 2026-12-06

### Added

- Add searchable Trash bulk selection, ordered batch restore, and separately confirmed batch permanent deletion with per-entry failure retention, progress feedback, and safe stop-after-current-item cancellation.

### Changed

- Replace the default-checked, unsupported file-cleanup control with a clear file-retention notice. Chat deletion now proceeds without requiring users to disable an unavailable capability; a Host-advertised safe cleanup option remains opt-in.
- Keep conversation files and shared attachments by default, and align the Trash manager documentation with title-aware search and explicit purge confirmation.
- Give the full-screen Trash manager modal semantics, a keyboard focus trap, Escape handling and focus restoration to its opener.

### Fixed

- Preflight the Host artifact locator, trusted root and write-lease layout before stopping or detaching live Sessions; unsupported providers now fail without changing live state.
- Keep Trash search disabled during active mutations so a mid-batch query change cannot clear failed or unprocessed retry selections.
- Prevent the delete confirmation from blocking all deletion attempts merely because the current Host cannot perform reference-aware file cleanup.

## [0.8.0] — 2026-11-28

### Added

- Add a one-click permanent Delete chat action beside Move to Trash, store display titles in Trash manifests, and render Trash as a full-page view.
- Add a default-checked file cleanup option. This Host build fails closed while the option is checked because it has no reference-aware file deletion capability; unchecking it safely deletes only the conversation and preserves shared files.
- Remove the session-ID typing requirement from Trash permanent-delete confirmation.

### Changed

- Use black styling for Move to Trash and red styling for the adjacent permanent Delete chat action; search and display Trash entries by conversation name.

## [0.7.1] — 2026-11-27

### Added

- Add real Harness Web/Chromium coverage for both sidebar delete entry points, the Host confirmation Modal, Trash listing and Restore; CI boots the pinned Web frontend and captures failure screenshots.
- Add real subprocess crash/recovery coverage before the Trash artifact move, after the source becomes a Trash tombstone, after the Trash commit point, and across the Restore move/reattachment window.

- Add an isolated Chromium visual-contract job that exercises the injected delete-dialog CSS against the Host Modal DOM structure and publishes desktop, dark-theme and mobile screenshots.

### Changed

- Cap configured Trash retention at ten years; larger finite values are clamped with a warning, and invalid values retain the seven-day default.
- Update the architecture guide's transaction sequence and ownership table to document projection-cache retention during recoverable Trash.
- Reuse the complete CI and CodeQL workflows as release prerequisites, so npm publication runs the same cross-platform, Chromium and pinned Harness compatibility gates instead of a weaker duplicate matrix.
- Correct the Trash lifecycle documentation: recoverable sessions retain their list projection and title until irreversible deletion; update the Host module summary to match.
- Await the Client Sessions catalog refresh after Restore settles, so the restored conversation is visible in the sidebar before the UI acknowledges completion.
- Preserve the owner Context's bound `waterfall`, `parallel` and `emit` operations alongside captured Host services, so lifecycle hooks keep their original receiver after Gateway rebinding.
- Add path-redacted, length-bounded Gateway error messages and details-key metadata to real-Harness RPC diagnostics, preserving privacy while making `gateway/internal` actionable.
- Unwrap the Connection `server-response` envelope in real-Harness diagnostics so CI captures the nested Remote success flag and Gateway error code rather than only the transport wrapper.
- Record the real Harness delete-capability RPC's HTTP status and safe error code in UI integration failures; assert that the description endpoint was reached and accepted.
- Capture real Harness UI screenshots before browser teardown and include bounded dialog/live-region evidence plus the failing stage in CI logs; wait for the final localized dialog title after the Host capability query settles.
- Preserve in-progress main-branch CI runs so expensive pinned Harness builds and two-process compatibility tests can finish; superseded pull-request runs remain cancellable.
- Rebuild the delete confirmation around the reference card: native Modal skin, compact heading/description, checked file-retention status, and aligned pill actions.
- Replace permanent-mode title typing with an explicit final confirmation click; keep attachment and workspace-file retention explicit and non-destructive.
- Refine the plain-element delete confirmation into a responsive, theme-aware card with safe-area spacing, bounded scrolling and reduced-motion support.
- Make delete, restore and purge actions single-flight at the UI boundary so rapid repeated clicks cannot dispatch duplicate Host mutations.

### Fixed

- Bound each Trash directory scan to 16 MiB of aggregate manifest data and abort on budget exhaustion or a manifest replacement, avoiding large metadata bursts and falsely complete partial listings.
- Distinguish unstarted Trash preparation from a committed move with an atomic manifest state transition; recover only when the original artifact and all transaction boundaries can be verified.
- Keep original session filesystem paths inside the Host; the Trash-list RPC now returns only the session identifier, deletion timestamp and optional recovery state needed by the browser.
- Serialize Trash-manager Restore and Purge synchronously, preventing rapid duplicate clicks from dispatching multiple Host mutations or closing the manager before the request settles.
- Reject incomplete or malformed Host outcomes in the Trash manager; Restore and Purge are only announced as successful when the Host explicitly confirms the corresponding mutation.
- Keep forward as well as reverse keyboard navigation inside the fallback modal when focus is unexpectedly moved outside the dialog, and restore focus to the sidebar trigger when the fallback Trash manager closes.
- Report permanent deletion as unsupported when the Host has no existing verifiable Session Store directory, matching the runtime path-safety guard instead of showing an action that must fail.
- Reject custom Trash roots that resolve inside the Session Store, including symlinked-parent aliases; validate the Trash root before listing, restoring, purging, sweeping or appending audit records.
- Keep Session-list projection metadata (including titles) while a conversation is in recoverable Trash; remove it only on permanent deletion, manual Purge, or retention expiry so Restore can rebuild the original sidebar row.
- Snapshot the injected persistence, session, workspace and optional Host services at plugin construction under a private Symbol, so Gateway call-context re-tracing cannot replace the dependencies used by Host operations.
- Treat Windows `EPERM` from a competing atomic lock-directory `mkdir` as contention only after `lstat` verifies the existing target is a real directory; permission failures and unsafe paths remain fail-closed.
- Preserve the plugin's injected Host-service Context separately from the Gateway's per-call `ctx` shadow, so Remote methods retain access to scoped dependencies without losing invocation context.
- Register Cordis's root `invocation` accessor required by the Typert source-mode Gateway, while preserving an accessor already installed by another Remote provider.
- Keep the close control aligned to the first title line when long chat titles wrap on narrow screens.
- Fail closed when Host deletion capabilities cannot be verified or the Session cannot be safely located; no destructive action is rendered or dispatched.
- Link the Host Modal's portaled dialog root to its actual heading and description for screen-reader context.
- Align the npm package description with the explicit permanent-delete confirmation now shipped.
- Handle synchronous exceptions from Host adapters through the same localized, retryable error path as rejected promises.
- Keep the confirmation open when a close or Escape action arrives before React has committed the in-flight state.
- Render an explicit fallback for malformed Trash timestamps instead of exposing the raw manifest value.
## [0.7.0] — 2026-11-27

### Added

- Add an optional Host attachment-owner release notification after a Session artifact is permanently removed. Trash and Restore preserve owners; permanent-mode deletion, explicit purge, and retention sweep notify only after artifact removal.
- Add regression coverage for successful notification ordering and fail-soft behavior when the Host provider cannot release owner rows.
- Add a deterministic regression for pin/archive and workspace-order changes that commit during stop hooks, verifying that Restore replays the latest snapshot.

- Add a reference-aware attachment GC RFC and a concrete Host Attachment Reference API proposal covering leased writes, durable Session owners, fork/Trash/purge integration, cross-process coordination, recovery and test gates.
- Add regression tests proving Trash, purge and permanent session deletion leave provider-owned image objects, generic-file objects and file aliases untouched.
- Add a test-only attachment reference model and 18 conformance scenarios for leases, Session owners, forks, Trash/Restore/Purge, read leases, index completeness, hard-link safety, mutation barriers and dry-run collection.

- Add a sidebar Trash manager with live item count, session-ID search, restore
  and finish-restore actions, and exact-ID confirmation before permanent purge.

- Document the session/attachment lifecycle, contributor workflow, security
  reporting path and issue templates; add a pinned two-process CI target for
  DeepSeek Harness 0.2.3-alpha.2.

### Changed

- Capture Trash restore metadata after stop hooks and Host write-lease acquisition,
  immediately before writing the transaction manifest, so Registry changes that
  finish during shutdown are preserved on Restore.
- Explain in the confirmation dialog that uploaded attachments and workspace
  files are retained; validate and publish the declared `engines.dsh` range.
- Include architecture, attachment, contributor and security documentation in
  the npm package so README links work for registry users.

### Fixed

- The plain-element dialog now dismisses only when the backdrop itself is
  clicked; clicks on controls and content no longer bubble into a close action.

### Security

- Keep physical attachment GC disabled: owner-release notifications never unlink provider objects, and failed notifications intentionally leave conservative stale references.
- Keep attachment deletion unavailable until the Host can prove an object is
  unreferenced across sessions, forks, restores and in-flight uploads.

## [0.6.0] — 2026-11-22

### Added

- Add a two-process integration job using real Cordis and JSONL persistence
  against pinned Harness 0.2.2-rc.4 and 0.2.2-rc.5 (Linux / Node 24). It
  verifies peer-held write-lease refusal, deletion after lease release with
  the native lock file moved alongside the artifact, and Restore/create
  destination-collision preservation of both copies. This is persistence-layer
  integration coverage, not a full Desktop/Web startup test.

### Changed

- On handle-based Hosts, acquire and hold the native JSONL write lease while removing or moving an existing session artifact; refuse with `session-delete/locked` when another Harness writer owns it. Older Hosts without `sessionPersistence.open()` retain the plugin-only lock.

### Security

- Fail closed for delete and restore when the persistence backend does not expose a trusted store root, regardless of whether its locator names a file, directory, or JSONL log.
- Keep the POSIX JSONL `session.lock` inode intact during permanent deletion; remove the session log and other artifact contents before releasing the native write handle.

### Known limitation

- Restore cannot reserve a missing destination through the current persistence API; exclusion against a concurrent cross-process create of the same session id remains outside the guarantee. The two-process test verifies that if the peer has already materialized the destination before atomic promotion, Restore fails safely and preserves both the trashed original and the peer-created session; it does not prevent or automatically resolve that id conflict.


## [0.5.0] — 2026-11-21

### Added

- Add a dependency-free per-session filesystem lock shared by cooperating plugin processes on the same host and local filesystem.
- Reconcile interrupted delete and restore transactions after the Host becomes ready, replaying idempotent workspace accounting and preserving ambiguous filesystem states for manual inspection.

### Changed

- Serialize delete, restore, purge, retention cleanup, startup recovery, and trash-move recovery under the same per-session lock; refresh trash state after acquiring the lock to avoid stale in-memory decisions.
- Harden cross-device trash and restore recovery with durable markers, staging paths, atomic promotion, tombstone cleanup, and content-identity checks.
- Replay delete-side workspace accounting and projection-cache cleanup when an interrupted trash operation is retried.

### Security

- Fail closed on malformed, ownerless, foreign-host, or unverifiable lock state; never reclaim a lock without confirming its same-host process is absent.
- Preserve files and surface conflicts when recovery cannot prove that source and destination artifacts are identical.

### Scope and limitations

- Cross-process exclusion applies to cooperating instances on one host and a local filesystem. It is not a distributed lock and does not protect against non-cooperating Harness-native session writers or arbitrary network filesystems.

## [0.4.1] — 2026-11-18

### Security

- Resolve existing filesystem components before deleting or restoring an
  artifact. A project-directory symlink that escapes the session-store root is
  now rejected with `session-delete/unsafe-path`; the artifact is left intact.

### Fixed

- Correct the localized plugin description so it documents recoverable trash,
  restore and permanent deletion instead of describing every deletion as
  immediately permanent.

## [0.4.0] — 2026-10-23

### Fixed

- **A restored conversation is visible again without a restart.** Restore used
  to move the files back only; the workspace membership, saved order, pin and
  archive mark that deletion released were never rebuilt, and the host
  re-adopts unaccounted stored sessions only during the startup history
  bootstrap — so a restored conversation stayed out of the sidebar until the
  next launch. Deletion now records the workspace accounting in the trash
  manifest, and restore reattaches the conversation through the host registry,
  replays the pin or archive mark, and emits `api-session/added` with the
  host's own session summary so the catalog row returns as well.
- **A partial restore is reported, never silent.** A reattachment that fails
  after the files are back resolves with `restored: true` and `reattached:
  false` (failed steps in `reattachFailures`, `needsRestart: true`), keeps
  the files in place and records the restore in the audit trail with a
  `partial` marker. It is never thrown as a failure and never reported as a
  full success.
- **A half-finished restore is recoverable.** An entry whose artifact has
  already moved back (a failed reattachment, or a process that stopped between
  the move and the accounting replay) is completed by the next Restore call
  instead of failing as `conflict`; the pending entry is marked
  `restoreState: "accounting-pending"`, holds no artifact, is reported by
  `listTrash`, and is superseded by a fresh delete.
- **A trash entry written by 0.3.0 or earlier restores with a best-effort
  workspace reattachment.** Such manifests carry no accounting record, so
  the owning workspace is inferred from the stored `cwd` — the same rule the
  startup bootstrap uses — and the restore still works when the host cannot
  resolve one.

### Changed

- `sessionDelete/restore` answers with backwards-compatible extra fields when
  a reattachment was attempted: `reattached`, `reattachFailures`,
  `needsRestart`, `reordered`, `inferred`, `announced`. A client that only
  knows `{ sessionId, restored, mode }` keeps working; a missing
  `reattached` means the host did its whole job.
- `sessionDelete/listTrash` reports `restoreState` for a pending-accounting
  entry (there is no wire change for older entries).
- The browser half asks the session catalog for a refresh after a restore when
  that service exists, so a host that cannot build a summary still renders the
  restored row, and shows a dedicated "restart the Harness" message only when
  the host explicitly reports `reattached: false`.
- The audit trail trim reuses the read that counted a fresh trail instead of
  reading the whole file twice on the mutation that crosses the record cap.
- New English and Chinese copy for the partial-restore message.

## [0.3.0] — 2026-10-22

### Added

- **Recoverable trash.** Conversations are moved into a trash area instead of
  being erased outright, and are purged automatically after `retentionDays`
  (default 7 days). The dialog can restore a trashed conversation, or escalate
  to permanent removal.
- **Restore, purge and trash listing.** New Remote endpoints
  `sessionDelete/restore`, `sessionDelete/purge` and `sessionDelete/listTrash`.
- **Capability discovery.** A new `sessionDelete/describe` endpoint reports
  the active mode, the retention window and whether the store can locate
  artifacts at all, so the browser can offer the right confirmation.
- **Audit trail.** Every mutation appends one JSONL record — action, session
  id, outcome, timestamp — with no conversation content.
- **True child count.** The deletion outcome now reports `childrenCount`
  alongside the capped `children` list.

### Changed

- The default deletion mode is now `trash`. Permanent deletion remains
  available through the `mode: permanent` config and through the dialog's
  "delete permanently" escalation.
- The confirmation dialog is mode-aware: trash mode explains the recovery
  window, permanent mode requires the conversation title to be typed before the
  destructive action unlocks.
- The UI primitives are loaded defensively, so a host build that no longer
  ships `@deepseek-ai/dsh-client-ui-primitives` degrades to plain elements
  instead of breaking the sidebar.

### Fixed

- **Path-safety guard.** Only a locator that names a `dir` or a `file` is
  removed, and the resolved path must lie inside the session store's root. An
  unexpected locator kind or an escaping path is refused with
  `session-delete/unsafe-path` and changes nothing.
- The removal target is no longer derived from `dirname()` of an unknown
  locator kind, which could have deleted an unrelated directory tree.

## [0.2.0]

### Added

- A "Delete conversation" row in the session "…" menu and a trash button on
  the session row.
- A confirmation dialog that names the conversation and reports the outcome.

### Fixed

- A failed log removal leaves the workspace accounting and the projection
  cache untouched, so the row stays listed and the request can be retried.
- Transient removal failures (`EBUSY`, `EPERM`, `EACCES`, `ENOTEMPTY`) are
  retried with back-off; every other failure fails immediately.