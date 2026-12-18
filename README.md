# @ybbmm/dsh-session-delete

[![CI](https://github.com/jack-001-a/deepseek-harness-session-delete/actions/workflows/ci.yml/badge.svg)](https://github.com/jack-001-a/deepseek-harness-session-delete/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40ybbmm%2Fdsh-session-delete)](https://www.npmjs.com/package/@ybbmm/dsh-session-delete)
[![license](https://img.shields.io/github/license/jack-001-a/deepseek-harness-session-delete)](LICENSE)
[![Node.js](https://img.shields.io/node/v/%40ybbmm%2Fdsh-session-delete)](package.json)

**Delete a conversation from the DeepSeek Harness sidebar — recoverably.**
**在 DeepSeek Harness 侧边栏删除对话——而且可以反悔。**

DeepSeek Harness can archive a conversation but never delete one — the session
log accumulates on disk forever. This plugin adds the missing action, and does
it the way a desktop product does: into a recoverable trash, with restore,
with a permanent-delete escalation, and with an audit trail. The confirmation
also makes clear that shared attachments and workspace files are retained.

> [中文说明](#中文说明) 在下方。

---

## What it adds

| Where | What |
|---|---|
| Session **"…" menu** | A red **Delete conversation** action registered through Harness's structured Session context-menu API, after the shipped Archive action |
| Session **row hover** | A trash button beside the shipped archive and pin buttons |
| **Confirmation dialog** | Uses a compact confirmation card, explains recovery and file-retention behavior, and requires an explicit final click for permanent deletion |
| **After deletion** | Reports what happened, and offers **Restore** and **Delete permanently** on the same dialog |
| Sidebar **Trash manager** | A count badge opens the searchable Trash list; restore entries later or permanently delete one after an explicit confirmation |

Deleting the conversation that is currently open reopens a new session in the
same workspace; the dialog stays open just long enough to acknowledge the
result. The Trash manager lives in the sidebar footer above Settings, so the
confirmation dialog can be closed without losing access to recoverable items.

## File and attachment handling

Deleting a conversation normally moves only its Session record to Trash. The
optional **Also delete files uploaded or generated in this chat** checkbox is
available when the Host exposes the inspected local attachment provider,
Session write handles, upload methods, and workspace FileSystem methods. It
starts unchecked. Selecting it changes the confirmation to **Delete chat and
files** and disables **Move to Trash**: file cleanup is irreversible.

When selected, the Host performs a reference-aware cleanup before reporting
success:

- It reads attachment references from the target Session's stored events and
  captures completed upload receipts through the Host's public
  `fileUploads.upload`, `uploadStream`, and `uploadImageStream` methods.
  It refuses while an upload for that Session is still pending.
- It flushes the Session store, inventories stored Sessions, and holds write
  handles for other cold Sessions while checking their references. A live
  Agent in another Session, an unverified Session inventory, or any remaining
  Trash entry blocks cleanup rather than risking a shared reference.
- For the shipped local attachment provider, it verifies the provider path,
  regular-file identity, content digest, byte count, and generic-file
  hard-link inventory before unlinking. Attachments referenced by another
  retained Session are kept; for generic files, only the target's exclusive
  display-name alias is removed. The canonical bytes are removed only when
  no other Session reference or unexplained hard link remains.
- It tracks files created through Harness `ctx.fs` writes when the execution
  policy supplies a Session ID and writable root. Only files first created by
  that Session, not subsequently written by another tracked Session, and still
  at the recorded file version are eligible. Existing files first observed
  through an update are never claimed as chat-created.

The feature deliberately does **not** delete arbitrary paths from a workspace.
Files created outside the tracked Harness FileSystem tools (for example by a
shell process, an external plugin, or before this plugin began tracking), files
whose ownership cannot be proven, and shared attachments remain in place.
Workspace-file ownership tracking is process-local; files created before the
current Host process started are not retrospectively claimed. The UI reports
how many chat-only files were removed and how many shared or unverifiable
items were retained.

File deletion is not compatible with recoverable Trash: selecting the checkbox
requires permanent deletion of the conversation too. If cleanup preflight
cannot obtain a complete inventory, it refuses before deleting the Session
and restores a previously trashed conversation to Trash where possible.
The Host's current APIs do not expose a global lifecycle barrier covering
new Session creation in every external Harness process; run all writers for a
shared store with this plugin loaded and avoid creating/forking Sessions during
the deletion. Unknown or changing state is handled conservatively.

The optional `fileUploads.onSessionPermanentlyPurged(sessionId)` callback is
still invoked after irreversible Session removal when a Host implements it.
It releases Host-side owner records; it is separate from the physical cleanup
described above. See [Attachment lifecycle](docs/attachment-lifecycle.md),
the [reference-aware GC RFC](docs/attachment-gc-rfc.md), the [Host Attachment
Reference API Proposal](docs/host-attachment-reference-api-proposal.md), and
the [executable attachment reference contract](docs/attachment-reference-conformance.md).

## Trash and restore

The default mode is `trash`:

1. Deletion is refused while the Session owns a running Agent turn, subagent,
   job or scheduled task; stop that work first. An idle live Agent is released
   through the captured public Harness `AgentHandle.dispose()` capability,
   which waits for loop shutdown and persistence-handle closure. If a live Agent
   predates the plugin or its owner handle cannot be captured, deletion fails
   closed before any artifact is moved. The Host-native write lease is then
   acquired when supported.
2. The artifact is **moved** into a Trash area next to the session store. Its
   manifest records the original path, deletion time, surviving child
   conversations, and a fresh snapshot of workspace accounting — owning
   workspace, display-slot anchor, pin and archive marks. That snapshot is
   taken after the stop/lease steps, immediately before the manifest is written,
   so registry changes that finish while the Host is stopping are included.
3. The row leaves the sidebar and workspace accounting is released. The
   session-list projection (including its title) is retained while the artifact
   remains recoverable, so Restore can rebuild the original row.
4. **Restore** moves the artifact back, **reattaches the conversation to the
   workspace accounting recorded in the manifest**, puts it back in its
   recorded display slot, replays a pin or archive mark, and announces the row
   to the browser — no restart needed. Reattachment is best-effort: if it
   fails, the restore reports it honestly (`restored: true`, `reattached:
   false`, `needsRestart: true`), keeps the files in place, and leaves a
   marked trash entry so a later Restore finishes the accounting without
   moving anything twice.
5. **Delete permanently** removes the trashed artifact and its retained
   projection metadata.
6. Anything still in the trash after `retentionDays` (default 7, maximum 3650
   days / ten years) is purged automatically, including its projection metadata.

Restore is idempotent: an entry whose files are already back (a failed
reattachment, or a process that stopped mid-restore) is completed by the next
Restore call instead of being reported as a conflict, and a completed restore
is gone from the trash, so restoring it again reports `not-found`.

### Manage the Trash from the sidebar

Open **Trash** from the sidebar footer (above Settings). Its count reflects the
Host's current Trash inventory. Search matches both the conversation title
and session ID. Rows show the saved display title when available, falling back
to the session ID for older entries, together with the deletion time. The Host
keeps the original filesystem path private rather than sending it to the
browser. **Restore** returns the conversation to its
recorded workspace; entries marked `accounting-pending` offer **Finish restore**
to retry only the workspace reattachment. A single-item **Delete permanently**
requires typing the exact full session ID; bulk purge uses a separate count-based
confirmation. The Trash is available only when
the active store supports recoverable deletion. Listing also runs the Host's
retention sweep, so expired entries may disappear when the manager is opened
or refreshed. Select individual rows or all currently visible search results
to restore several conversations in order. Bulk permanent deletion requires a
separate final confirmation; entries with pending workspace reattachment are
excluded, and failed entries remain selected for retry. A running batch can
stop after its current Host transaction without interrupting that transaction;
not-yet-processed entries remain selected. Changing the search clears the
selection so hidden rows cannot be acted on accidentally. The manager is an
accessible modal: Tab and Shift+Tab stay inside it, Escape closes it when no
Host mutation is running, and closing returns focus to the sidebar opener.
Search is disabled during a Host mutation so changing the query cannot clear
the selection of failed or not-yet-processed entries.

A trash entry written by 0.3.0 or older has no accounting record. Restoring one
still puts the files back and tries to infer the owning workspace from the
stored `cwd`, but when the host cannot resolve it the row reappears only after
a restart — that is what the startup history bootstrap is for.

On startup, after the Host signals that its workspace and storage services are
ready, the plugin reconciles up to 50 pending trash transactions. It retries
the idempotent workspace/cache cleanup for committed deletes, and completes
restores interrupted after the artifact reached its original path. Entries
whose source and destination state is ambiguous are preserved and logged
instead of being deleted or reattached speculatively. A larger backlog is left
for a later launch.

### Cross-process operation locking

Delete, restore, purge, retention cleanup and startup recovery share an
atomic filesystem lock per session. Lock directories are stored beside the
session-store root, not inside the project tree. The exposed session-store
path is canonicalized before deriving the lock directory, so processes that
reach the same store through symlink aliases use the same lock location. Each
lock records its host, PID and a random ownership token; a contender waits for
a live owner and only reclaims a lock after the same-host PID is confirmed
absent and the lock directory is atomically moved aside. Unknown, malformed,
foreign-host or permission-denied lock state fails closed. A crash or
owner-metadata write failure after creating the lock directory can therefore
require manual removal of that orphan lock directory after verifying that no
operation is running.

This lock coordinates cooperating instances of this plugin on the same host
and a local filesystem. It does not serialize the Host's workspace-registry
writes (native archive, pin, unpin and membership changes), and its activity
check / stop request remain scoped to the current Host instance. The Trash
manifest samples workspace accounting after stop hooks and Host write-lease
acquisition to reduce the stale-snapshot window, but the Host exposes no
transaction that spans that snapshot and the later membership/pin/archive
release. An in-flight registry write or a mutation from another Harness
process can still race the snapshot; the plugin lock is not a Registry lock.

### Host-native session write leases

On Hosts that expose the handle-based
`ctx.sessionPersistence.open(sessionId, 'write')` API, deletion now obtains
the provider's native write handle after stopping and detaching a live session.
For a live writer that is still closing, acquisition is retried briefly. The
handle is held until the session log has been removed from its original store path; a
competing Harness writer is refused with `session-delete/locked` and the
artifact is left untouched. The shipped JSONL provider's POSIX
`session.lock` inode is kept in the now-empty session directory during
permanent deletion, because unlinking it while held would break exclusion.
When the conversation is moved to Trash, the complete directory (including
that lock file) moves together. Windows uses the provider's named kernel
semaphore and has no on-disk lock file.

This native integration is deliberately limited to the shipped JSONL artifact
layout, whose lease lifecycle has been inspected. An unknown provider layout
fails closed rather than having a private lock file moved or unlinked
speculatively. Older Hosts whose persistence provider does not expose
`open()` retain the plugin-only lock; they do not gain cross-Harness writer
exclusion from this change.

### Two-process compatibility tests

CI runs the plugin and the real Harness JSONL persistence provider in two
independent Node processes sharing one store (Linux, Node 24), against pinned
Harness **0.2.2-rc.4**, **0.2.2-rc.5**, **0.2.3-alpha.2**, **0.2.3-alpha.4**,
**0.3.0-rc.2**, **0.3.0-rc.3** and **0.3.0-rc.4**.
The tests verify that a peer-held
native write lease blocks deletion without damaging the session, that deletion
succeeds after the peer releases the lease while moving `session.lock` with
the artifact, and that a Restore/create race refuses atomic promotion when the
peer has already materialized the destination and preserves both copies.
These tests exercise the Cordis/persistence integration; they are not a full
Desktop/Web application startup or UI test. See the
[CI run and uploaded evidence](https://github.com/jack-001-a/deepseek-harness-session-delete/actions/runs/45018367280).

### Real Harness Web UI test

The pinned **0.3.0-rc.2**, **0.3.0-rc.3** and **0.3.0-rc.4** Harness lanes also boot the real Web frontend and Host,
installs this package as a local Profile layer, and drives Chromium through
both Session sidebar delete entry points, the Host confirmation Modal, the
Trash manager and Restore. It verifies the durable session file and workspace
membership before and after each mutation. A failure uploads a browser
screenshot; this test complements rather than replaces the fast CSS/DOM visual
contract below.

**Restore has a remaining race boundary.** The persistence API cannot open a
write handle for a missing destination, and `create()` does not reserve an
unmaterialized session id across processes. The two-process test verifies the
collision-safe outcome when a peer materializes the same id before Restore's
atomic directory promotion: promotion fails and both the Trash artifact and
peer-created session are preserved. This is not a reservation protocol and
does not prevent the competing create or automatically resolve the resulting
id conflict. Closing that gap needs a Host-native quarantine/reservation API
and crash-recovery tests. The plugin lock is also not a distributed lock:
shared network filesystems, multiple hosts and PID-namespace mismatches are
outside its guarantee.

Setting `mode: permanent` in the plugin config removes the intermediate Trash
step and deletes outright. The dialog presents the conversation title and an
explicit destructive action; the final click is the confirmation. When safe
file cleanup is unavailable, an informational retention note makes clear that
attachments and workspace files remain.

## What exactly is removed

| Artifact | Effect |
|---|---|
| Session log artifact (`~/.dsh/sessions/<project-key>/<session-id>/`, log + lock file) | moved to the trash with its lock file, or the log contents are removed permanently; POSIX keeps the empty `session.lock` inode for future writer exclusion |
| Session-list projection (`~/.dsh/storages/session_projcache/sessions/<id>.json`) | retained while the artifact is recoverable in Trash; removed and re-checked against late checkpoint writes only after permanent deletion, manual Purge or retention expiry |
| Workspace accounting — membership, saved order, pin, archive mark | released |
| Live session and agent store entries | detached *before* the files are moved, so no writer re-creates the log |
| Attachments (`~/.dsh/attachments`) | **kept** — content-addressed and shared between sessions |
| Temp spill files | not touched (the host sweeps them by age) |
| Conversations forked *from* this one | **kept**; the dialog names how many still point at the deleted parent |

## Safety

Deletion is a transaction with one irreversible step, and that step runs
before anything becomes user-visible:

1. Resolve the target (live or stored), and refuse while work is running.
2. Stop and detach a live session.
3. **Move the log artifact out of the store.**
4. Release workspace accounting.
5. Retain the session-list projection while the artifact is recoverable in
   Trash; remove it, with a late-checkpoint re-check, only after irreversible
   deletion (permanent mode, manual Purge or retention expiry).
6. Announce the removal.

- **A failed removal changes nothing.** If the artifact cannot be moved
  (typically a writer still closing), the request fails with
  `session-delete/io` *before* accounting and cache are touched, so the row is
  still listed and retrying is meaningful.
- **Retries only transient failures.** `EBUSY` / `EPERM` / `EACCES` /
  `ENOTEMPTY` are retried with back-off (8 attempts, ~1.8 s); anything else
  fails immediately instead of burning the budget.
- **Only known targets are ever removed.** The store's locator must name a
  kind the plugin knows (`dir`, `file`, or the shipped store's `jsonl`), and
  the resolved path must lie inside the session store's root. Both normalized
  and filesystem-resolved paths are checked, so a symlink in an existing path
  component cannot redirect removal outside the store. Anything else is
  refused with `session-delete/unsafe-path` and changes nothing — a malformed
  locator can never turn into an arbitrary directory removal.
  The store's own `root` is the anchor for that check, never a path derived
  from the target: a self-derived root would make the containment test
  vacuous. If a persistence backend does not expose that root, deletion and
  restore fail closed for **all** artifact kinds, including `file` and
  `dir`; a locator alone is not proof that its path belongs to the session
  store. The shipped store's `jsonl` kind names the log *file*, which lives
  beside the session's write-lease lock file, so that kind removes the
  session directory that owns it — and only after the store's root has
  proved the layout.
- **Refuses while the conversation is busy.** A running turn, subagent,
  background job or scheduled reminder makes the Host reject the request, and
  the dialog says why.
- **No double deletion.** A repeated click joins the deletion already in
  flight instead of interleaving two runs.
- **Restore never half-succeeds silently.** The artifact move runs first and
  reports the usual error codes when it fails. Everything after it — the
  workspace reattachment, the pin/archive replay, the browser announcement —
  is reported per step: a failure is returned as `reattached: false` with the
  failed steps in `reattachFailures` and recorded in the audit trail with a
  `partial` marker, never as an unqualified success and never as a thrown
  error that would suggest nothing came back.
- **Everything is audited.** Each mutation appends one record — action, session
  id, outcome and timestamp — to `audit.jsonl` next to the trash. Failed
  filesystem removals also record the stable error code, operation mode and
  actual attempt count. Successful file removal followed by incomplete
  workspace, projection-cache, supported attachment-owner or removal-event
  cleanup is marked `partial`; an unavailable optional Host callback is not
  treated as a failure. Partial restore recovery is marked explicitly too. Conversation content and
  artifact paths are never written to the trail, and the file is trimmed to
  its newest records so it cannot grow without bound.

## Error codes

The Host answers with stable codes; the dialog localizes them.

| Code | Meaning |
|---|---|
| `session-delete/active` | The conversation still owns running work |
| `session-delete/not-found` | It was already deleted (or never existed) |
| `session-delete/io` | The artifact could not be removed; nothing was changed |
| `session-delete/unsupported-store` | This build's store cannot name the artifact; nothing was changed |
| `session-delete/unreadable` | The log exists but cannot be read by this build |
| `session-delete/unsafe-path` | The store named a target outside its own root; nothing was changed |
| `session-delete/trash-unavailable` | The trash area is not usable; nothing was changed |
| `session-delete/conflict` | The target of a restore is already occupied by a different artifact |
| `session-delete/invalid-request` | Malformed request (defensive) |

A restore whose files came back but whose accounting replay failed is **not an
error**: it resolves with `restored: true` and the partial-restore fields listed
below, because the conversation is on disk again and only its sidebar
accounting is missing.

## Remote endpoints

| Endpoint | Purpose |
|---|---|
| `sessionDelete/delete` | Delete one conversation |
| `sessionDelete/describe` | Report the active mode, the retention window and what the store supports |
| `sessionDelete/restore` | Restore a trashed conversation |
| `sessionDelete/purge` | Remove a trashed conversation permanently |
| `sessionDelete/listTrash` | List the trash, newest first; a `restoreState: "accounting-pending"` entry holds no artifact and waits for a retry |

`sessionDelete/restore` answers with `{ sessionId, restored, mode }` plus, when
a reattachment was attempted, these fields (each present only when it applies):
`reattached`, `reattachFailures` (step names, partial outcome only),
`needsRestart` (partial outcome only), `reordered` (only when the recorded slot
could not be applied), `inferred` (legacy entry) and `announced` (only when the
browser was told). A client that only knows the three base fields treats a
missing `reattached` as a full restore, which is also what an older host reports.

## Config

Tunables live in the plugin's `cordis.patch.yml`, so they survive upgrades.
Every key is optional.

```yaml
- id: ybbmm-dsh-session-delete
  name: '@ybbmm/dsh-session-delete'
  config:
    mode: trash          # 'trash' (recoverable) or 'permanent'
    retentionDays: 7     # 0–3650 days; values above ten years are clamped
    # trashRoot: ~/.dsh/.trash
```

| Key | Default | Meaning |
|---|---|---|
| `mode` | `trash` | `trash` is recoverable, `permanent` deletes at once |
| `retentionDays` | `7` | Retention window in days (0–3650; larger values are clamped to ten years) |
| `trashRoot` | `<parent of the session store>/.trash` | Where the trash and the audit trail live |

The trash deliberately sits **outside** the session store. The shipped
store lists *every* directory under its root as a candidate project, so a
trash inside `~/.dsh/sessions` would be read back as live conversations and
resurrect them. The default is therefore a sibling of the sessions tree.

## Install

From the plugin market: search for **Session Delete**.

Manually:

```bash
dsh plugin add @ybbmm/dsh-session-delete
```

From a local directory (development):

```bash
dsh plugin add ./session-delete
```

Restart the Harness if your profile does not hot-reload plugin bundles.

## Compatibility

- A historical Desktop/Web UI verification was performed against DeepSeek
  Harness **0.2.1-rc.2** (Windows, Chinese and English UI). The current minimum
  supported version is **0.2.2-rc.4**, the first pinned release in this
  compatibility matrix with the structured Session context-menu package.
  The two-process persistence matrix covers **0.2.2-rc.4**, **0.2.2-rc.5**,
  **0.2.3-alpha.2**, **0.2.3-alpha.4**, **0.3.0-rc.2**, **0.3.0-rc.3** and **0.3.0-rc.4**.
  The real Harness Web/Chromium lane runs against **0.2.3-alpha.2**,
  **0.3.0-rc.2**, **0.3.0-rc.3** and **0.3.0-rc.4**. These
  are integration gates, not Desktop packaging certification for every version.
- The package declares
  `engines.dsh: >=0.2.2-rc.4 <0.3.0 || >=0.3.0-rc.2 <0.4.0`. Treat this as
  the supported range, not a claim that every prerelease was manually tested.
  Harness **0.3.0-rc.2**, **0.3.0-rc.3** and **0.3.0-rc.4** require Node.js **24.22.3+** in the 24.x line or
  **26.13.1+** in the 26.x line.
- **No additional npm runtime dependencies.** The Host bundle uses Node
  built-ins; the browser integration uses the Harness-injected primitives and
  structured context-menu service.
- It deliberately builds on a few host internals: the session store and
  persistence services, the workspace registry (including `attachSession` and
  the pin/archive sets, which is how a restore puts a conversation back), the
  API session controller's list state (for the `api-session/added` summary),
  the storage-domain projection cache, and the API Gateway's runtime *SRC*
  dispatch for services that carry a `typertRemote` binding plus Remote method
  markers. A host release that reshapes those may need a plugin update — pin
  your host version if you depend on this. Each of those is read defensively:
  a missing one degrades the restore to the older files-only behaviour and is
  reported, never thrown.
- The browser half loads the host's UI primitives defensively. If a future
  host build drops `@deepseek-ai/dsh-client-ui-primitives`, the action still
  works with plain elements instead of breaking the sidebar.
- **Persistence backend support is intentionally narrow.** Deletion requires
  a verifiable per-Session location and store root. Harness 0.3 uses the public
  `stat(sessionId).location` snapshot and `config.root`; Harness 0.2 falls
  back to the legacy `locate()` and exposed `root`. On handle-based Hosts,
  only the shipped JSONL artifact layout is verified against the native write
  lease; other handle-backed layouts fail closed. The upstream SQLite provider
  stores multiple Sessions in one shared
  `.segments/sessions.sqlite` database and exposes no per-Session deletion or
  retention API, so this plugin intentionally disables deletion for SQLite
  stores rather than unlinking a shared database. See the upstream
  [SQLite provider limitations](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/session-persistence-sqlite/README.md#known-limitations-and-deferred-work).

## How it works

- **Host half** (`index.js`) registers a `sessionDelete` service with a
  `typertRemote` binding and a hand-written Remote method marker, which makes
  the endpoints reachable through the Gateway without generated Typert
  artifacts. On Harness 0.3 the artifact comes from the public
  `sessionPersistence.stat(sessionId).location` snapshot and the trusted root
  from `sessionPersistence.config.root`; 0.2 retains a guarded fallback to
  `locate()` and the exposed `root`. Both paths undergo the same canonical
  containment and symlink checks.
  On current handle-based Hosts, only the shipped JSONL layout is verified
  against the native write lease; unverified handle-backed layouts fail closed
  before a live Session is stopped or detached. In particular, the upstream
  SQLite provider stores many Sessions in one shared database and has no
  per-Session deletion API, so it is intentionally unsupported. Deletion
  captures the workspace accounting into the trash
  manifest before releasing it; restore replays it through the registry's own
  `attachSession` / `insertSessionBefore` / `pinSession` / `archiveSession`,
  which is what makes the workspace follow stream update the sidebar, and
  emits the inverse of the deletion's `api-session/removed` event
  (`api-session/added`, with the host's own session summary) so the catalog row
  comes back too.
- **Browser half** (`client.js`) registers the delete action with the
  structured `contextMenus` service, contributes its row-hover button through
  `sidebar.workspaces.session.row.action`, and renders the confirmation in
  `shell.overlay`. It retains the legacy Session-menu Slot as a fallback for
  Hosts without the structured service. Endpoints are called over the shared
  connection RPC. The dialog is keyed by the
  Session it deletes, so one request's in-flight/error/success state never
  leaks into the next. After a restore it asks the session catalog for a
  refresh (when that service exists) so a host that could not build a summary
  still renders the restored row.
- Styles copy the host's own geometry, renamed under a plugin prefix, and use
  only `--dsw-alias-*` theme tokens, so light/dark and theme switching follow
  the app.

## Accessibility

- The Host Modal exposes the confirmation as a named dialog, with its heading
  and description connected through ARIA. Focus moves into it on open and
  returns to the control that opened it on close; `Escape` cancels unless a
  deletion is already in flight.
- The pending, error and outcome states are announced.
- The dialog is fully operable from the keyboard.

## Known limitations

- **No toast.** The workspace toast slot's key domain is closed to third-party
  plugins; the dialog's in-place acknowledgement is the confirmation instead.
- **UI copy is English and Chinese only.**
- Deleting a conversation does not delete files the conversation *produced* in
  your workspace — only the conversation itself.
- A conversation created but never written to disk has no artifact; deleting it
  releases the row and reports `removed: false`, but the empty slot can linger
  in the Host's in-memory pending list until the next restart.
- The search index (`dsh-session-query-sqlite`) reconciles against the
  persistence listing on every query, so it drops the deleted conversation on
  the next search rather than eagerly.
- The trash is a plain directory next to the session store. It is not shared
  between machines and does not sync.
- **Restore is only as exact as the host API allows.** The workspace registry
  has `attachSession` (which prepends) and `insertSessionBefore`, not an
  "insert after"; the recorded slot is restored when the session that followed
  the deleted one still exists, otherwise the conversation is accounted at the
  front. Pinning always prepends, so a restored pin is in the pinned set but
  may not hold its old position among the pinned sessions. The workspace
  projection itself is followed by the browser's own workspace stream, so no
  extra client RPC is needed for it.
- A restore that could not reattach the workspace accounting leaves the files
  and the row metadata in place and reports `needsRestart: true`; the next
  launch re-adopts the session through the host's history bootstrap.

## Project documentation

- [Architecture and deletion lifecycle](docs/architecture.md)
- [Attachment lifecycle and safe cleanup boundary](docs/attachment-lifecycle.md)
- [Reference-aware attachment GC RFC](docs/attachment-gc-rfc.md)
- [Host Attachment Reference API Proposal](docs/host-attachment-reference-api-proposal.md)
- [Executable attachment reference contract](docs/attachment-reference-conformance.md)
- [Contributing and local checks](CONTRIBUTING.md)
- [Security reporting](SECURITY.md)

## Development

```bash
npm run check       # Syntax-check Host, client, E2E fixtures and test helpers
npm test            # Node tests: Host ordering/retry/Trash and client dialog behavior
npm run test:browser # Optional Chromium checks for the injected dialog CSS contract
```

The Node tests run against the real modules with fake Cordis contexts and a
minimal React stand-in; they need no Harness installation. The optional browser
job installs a pinned Playwright runtime in CI, reads the CSS directly from
`client.js`, and checks the Host Modal DOM contract at desktop and mobile
viewports in light and dark themes. CI uploads desktop, dark-theme and mobile
screenshots as reviewable artifacts; this is a browser layout contract, not a
pixel-diff against a platform-dependent reference image.

To run the browser contract locally, install its optional test-only dependency
and Chromium, then run the script:

```bash
npm install --no-save --package-lock=false playwright@1.65.1
npx playwright install chromium
npm run test:browser
```

## 中文说明

DeepSeek Harness 只能归档会话、无法真正删除，日志会一直堆积在磁盘上。这个插件补上了缺失的删除能力，并且按桌面产品的做法来做：**先进回收站，可还原、可彻底删除、有审计记录。**

**新增内容**：通过 Harness 结构化 Session context-menu API 加入会话「…」菜单的**红色「删除聊天」**（位于原生归档操作之后）、会话行悬停时的垃圾桶按钮，以及一个参考原生桌面体验的确认卡片，显示聊天标题、是否可恢复和文件保留状态；永久删除通过明确的最终确认按钮执行。删除后确认框会原地显示结果，并提供**还原**与**彻底删除**两个后续操作。删除当前正在看的对话后，会在同一工作区重新打开一个新会话。侧边栏「设置」上方新增**回收站管理入口**，显示回收站数量，可按会话名称或 ID 搜索；恢复会话；单条永久删除需输入完整会话 ID，批量永久删除需额外确认选中数量。列表优先显示已保存的对话名称，旧条目回退显示会话 ID 与删除时间，不向浏览器暴露原始文件路径。支持逐项选择或按当前搜索结果批量选择并依次恢复；批量永久删除需要额外的最终确认，处于工作区重挂接待完成状态的条目不会被批量清除，失败条目会保留以便重试。批量操作过程中可以请求在当前宿主事务完成后停止，不会强制中断正在执行的文件操作；未处理条目会继续保持选中。切换搜索词会清空选择，避免误操作隐藏条目。回收站管理器使用可访问的模态对话框：Tab/Shift+Tab 在对话框内循环；没有 Host 操作进行时可按 Escape 关闭，关闭后焦点返回侧边栏入口。Host 操作期间搜索框会暂时禁用，避免清空失败或未处理条目的重试选择。

**删除顺序是事务式的**：解析目标 → 拒绝仍在运行的 Agent 轮次、子 Agent、任务或计划任务（需先停止这些工作）→ 对空闲的实时 Agent 使用捕获的官方 `AgentHandle.dispose()` 完成循环收敛与持久化句柄关闭；无法取得句柄时安全拒绝且不移动文件 → 在支持新式持久化接口的 Harness 上取得宿主原生写租约 → **把日志移出存储**（移出前先把工作区记账写入回收站清单：所属工作区、显示位置锚点、置顶/归档标记）→ 释放宿主租约 → 释放工作区记账 → 在可恢复回收站模式下保留会话列表投影（包括标题），以便还原时重建原始列表行；仅永久删除、手动彻底清除或保留期清扫后才删除该投影 → 广播移除事件。若另一个 Harness 写入者仍持有会话租约，会返回 `session-delete/locked`，本次不移动文件。

**还原是完整的**：文件移回后，插件会按清单重新挂回工作区、回复到原来的显示位置（锚点仍存在时）、重新置顶或归档，并向界面广播 `api-session/added`，所以**不必重启就能在侧边栏重新看到**。重新挂接失败时不会假装成功：结果会给出 `reattached: false` 与 `needsRestart: true`，文件保持在原位，回收站条目保留为 `accounting-pending`，再点一次「恢复」只补做记账、不会重复移动文件。旧版本（0.3.0 及更早）写入的条目没有记账信息，只会尽力按 `cwd` 推断工作区，必要时仍需重启。

**状态变更**：会话日志目录（日志 + 锁文件，移入回收站）、工作区记账（成员关系/排序/置顶/归档标记）；会话列表投影（包含原始标题）在回收站可恢复期间保留，仅在永久删除、手动彻底清除或保留期清扫后删除。

**回收站保留期**：默认 7 天，可配置为 0–3650 天（最长 10 年）；超过上限的值会被限制为 3650 天，避免产生实际无限期的回收站。

**不会删的**：附件目录（按内容寻址、可能被多个会话共享）、工作区中由对话上传或创建的文件、临时 spill 文件、由该对话分叉出的子会话（确认框会提示数量）。当前 Host 不支持安全文件清理时，确认框会明确说明文件会保留，删除会话不再被一个无法执行的清理选项阻断；只有 Host 明确提供安全清理能力时，才显示默认不勾选的可选项。当前插件版本支持可选 Host 回调 `fileUploads.onSessionPermanentlyPurged(sessionId)`：仅在永久删除模式、手动永久清除或回收站保留期清理真正移除 Session artifact 后调用；移入回收站和还原都保留附件 owner。回调失败会记录警告并保留过量引用，不会把已经成功的日志删除报告成失败。该回调只释放引用记录，不会 unlink 附件；本次核对的 Harness 上游版本尚未包含 Provider 引用账本或 owner 释放实现，因此该可选回调在该版本中不会实际释放 owner。当前尚未开放物理 GC。详见 [附件生命周期说明](docs/attachment-lifecycle.md)、[安全 GC 设计 RFC](docs/attachment-gc-rfc.md) 和 [Host 附件引用 API 提案](docs/host-attachment-reference-api-proposal.md)。

**错误码**：`active`（仍有运行中的工作）、`locked`（另一个 Harness 写入者仍持有租约）、`not-found`（已删除或不存在）、`io`（文件无法移动，未做任何改动）、`unsupported-store`（当前版本无法定位文件）、`unreadable`（日志无法读取）、`unsafe-path`（目标不在会话存储根目录内）、`trash-unavailable`、`conflict`、`invalid-request`（请求非法）、`live-owner-unavailable`（实时 Agent 的所有者释放句柄不可用，本次未删除）。

**路径安全**：只会删除存储定位器明确给出的 `dir` 或 `file`；既检查归一化后的路径，也解析现存路径组件中的符号链接。任何最终指向会话存储根目录之外的路径都会被拒绝，不做任何改动。

**重试策略**：只对 `EBUSY`/`EPERM`/`EACCES`/`ENOTEMPTY` 这类"句柄还没关"的瞬时错误做退避重试（8 次，约 1.8 秒），其他错误立即报错，不会把时间耗在无效重试上。

**审计**：每次删除、还原、彻底删除都会向回收站旁的 `audit.jsonl` 追加一条记录（动作、会话 ID、结果、时间），**不写入任何对话内容**。

**兼容性**：桌面/Web UI 已在 DeepSeek Harness `0.2.1-rc.2`（Windows，中英文界面）上人工验证；双进程 JSONL 写租约 CI 覆盖 `0.2.2-rc.4`、`0.2.2-rc.5`、`0.2.3-alpha.2`、`0.2.3-alpha.4`、`0.3.0-rc.2`、`0.3.0-rc.3` 和 `0.3.0-rc.4`；真实 Harness Web/Chromium UI CI 覆盖 `0.2.3-alpha.2`、`0.3.0-rc.2`、`0.3.0-rc.3` 和 `0.3.0-rc.4`（Linux / Node 24）。当前支持范围从 `0.2.2-rc.4` 起：`>=0.2.2-rc.4 <0.3.0 || >=0.3.0-rc.2 <0.4.0`。Harness `0.3.0-rc.2`、`0.3.0-rc.3` 与 `0.3.0-rc.4` 要求 Node.js 24.22.3+（24.x）或 26.13.1+（26.x）。没有额外 npm 运行时依赖；Host 使用 Node 内置模块，浏览器端由 Harness 注入结构化 context-menu 服务与 UI primitives。实现依赖少量宿主接口（会话持久化、工作区注册表、会话列表状态与事件、投影缓存和 API Gateway 远程派发），因此宿主接口变化时可能需要适配。0.3 优先从公开的 `sessionPersistence.stat().location` 和 `config.root` 读取文件位置，0.2 兼容路径使用旧 `locate()` / `root`；均会执行相同的路径包含性和符号链接校验。当前 handle-based Host 仅验证官方 JSONL 会话目录；上游 SQLite provider 将多个会话存入共享数据库，且没有逐会话删除/保留 API，因此插件会禁用该存储上的删除入口，并在 Host 端提前拒绝直接调用，不会先停止或摘除活跃会话。

**已知限制**：没有全局 toast（插件无法使用该槽位），确认框内的原地提示即反馈；界面文案仅中英文；旧版 Harness 没有 `sessionPersistence.open()` 时仍只有插件实例间的协作锁；restore 的目标路径尚无宿主级预留接口，因此仍不能阻止另一个 Harness 创建同 ID 会话。双进程测试已验证对端在 Restore 原子提升前创建目标时，双方文件都会保留，但这属于冲突保护而非 ID 预留，冲突仍需后续解决。POSIX 永久删除后会保留空目录中的 `session.lock` 稳定锁文件（不会被会话列表视为有效会话）；从未落盘的空白会话删除后，宿主内存里的 pending 条目可能要等重启才彻底消失。还原的精确程度受宿主 API 限制：显示位置只在锚点仍存在时恢复，否则排到最前；置顶只能前置、无法还原其在置顶集合中的旧顺序；记账恢复失败时需重启后由启动引导重新接管。

## License

[MIT](LICENSE)
