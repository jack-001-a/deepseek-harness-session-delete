# Architecture

This document describes the current implementation across index.js and its
Host modules (session-artifacts.js, session-artifact-locator.js,
session-artifact-operations.js, session-workspace-accounting.js,
session-trash-transactions.js, session-delete-transactions.js,
session-capabilities.js, session-agent-lifecycle.js,
session-host-metadata.js, session-filesystem.js, session-lock.js, session-audit.js,
session-trash-index.js, session-trash-maintenance.js, attachment-reference-inventory.js,
attachment-tracking.js, attachment-cleanup.js and
session-controller-agent-registry.js), plus client.js (browser UI). It is
intended to make the safety boundaries reviewable before either side is changed.

## Responsibilities

| Area | Owner | Responsibility |
|---|---|---|
| Session selection | client.js | Adds the sidebar menu action and row action; captures the selected session id and display title |
| Confirmation | client.delete-dialog.js (lazy chunk) | Asks the Host for capabilities, explains Trash vs. permanent mode, confirms the target, and reports the result |
| Trash manager | client.trash-manager.js (lazy chunk) | Lists path-free Host Trash entries from the sidebar footer, searches saved titles and session IDs, supports individual and bulk restore/purge, and guards destructive actions |
| Persistence orchestration | index.js | Owns the Host service shell and Remote method descriptors |
| Agent/Session lifecycle | session-agent-lifecycle.js | Captures the owning Host scope, observes public AgentHandles and performs exact owner disposal or Session detachment |
| Host metadata | session-host-metadata.js | Bounds Trash retention, releases attachment owners after purge, clears stale Session-list projection rows and enumerates capped child-session metadata |
| Session capabilities | session-capabilities.js | Reports store/Trash capabilities and fails closed before advertising or preparing optional attachment cleanup |
| Delete transactions | session-delete-transactions.js | Orchestrates live/stored deletion, preflight, irreversible artifact commit and fail-soft post-commit cleanup |
| Trash transactions | session-trash-transactions.js | Serializes restore/purge with deletion, verifies interrupted moves, restores artifacts and records pending accounting recovery |
| Session artifact method facade | session-artifacts.js | Composes the locator and mutation method groups while preserving the Host prototype API |
| Session artifact trust | session-artifact-locator.js | Resolves provider locators against the store root and validates a Trash root outside the store |
| Session artifact I/O | session-artifact-operations.js | Owns Trash movement, cross-device promotion, bounded removal retries and physical-removal postconditions |
| Filesystem safety | session-filesystem.js | Provides bounded reads, path canonicalization, Trash path validation, atomic metadata writes and artifact-tree identity comparisons |
| Cross-process coordination | session-lock.js | Owns the per-session filesystem lock, audit lock and Host-native Session write lease |
| Workspace transaction orchestration | index.js | Calls workspace capture/release/replay at the existing delete/restore commit points |
| Workspace accounting | session-workspace-accounting.js | Snapshots membership/order/pin/archive state, restores it best-effort, and announces the restored Session |
| Session-list projection | session-host-metadata.js | Retains cached row/title metadata while Trash is recoverable; clears it only after irreversible removal |
| Recovery | index.js | Reconciles interrupted Trash/restore transactions at startup and on later operations |
| Trash index | session-trash-index.js | Reads bounded manifests and maintains the in-memory Trash projection |
| Trash maintenance | session-trash-maintenance.js | Replays committed Trash/restore transactions at startup and runs bounded retention purges |
| Attachment reference inventory | attachment-reference-inventory.js | Validates and scans bounded Session event graphs into content-addressed image/file references |
| Upload/workspace tracking | attachment-tracking.js | Tracks pending upload receipts and Session-created/used workspace files without guessing file ownership |
| Attachment cleanup transaction | attachment-cleanup.js | Pins other Sessions, builds a cross-Session reference inventory, and verifies provider paths, digests and hard-link identity before unlinking |
| Audit | session-audit.js | Appends bounded metadata-only JSONL records with descriptor/path validation; conversation content is never copied into the trail |


The Client entry remains a small lifecycle/RPC adapter. Delete confirmation
and Trash management are registered as separate package-local chunks and
fetched through `require.async()` only when their respective surfaces open.
Opening the delete confirmation does not download the bulk Trash-management
code. The entry renders an accessible loading state while the selected chunk
arrives; a chunk failure leaves every destructive action unavailable and offers
retry/close rather than falling back to an incomplete dialog.

The browser calls sessionDelete/describe, delete, restore, purge and
listTrash through the Host API Gateway. A footer action in the sidebar opens
the browser-side Trash manager; it does not implement a second persistence
path. The implementation deliberately uses Node built-ins
only; do not add runtime dependencies without checking the local bundle
resolution constraints described in the module header.


## Attachment-cleanup capability preflight

The browser passes the target Session ID to describe(sessionId). The Host
only advertises chat-file cleanup after flushing and reading a complete,
identity-unique Session inventory, verifying that the target is either stored
or still live, confirming that no upload is pending, and checking that every
other stored Session has no live Agent. The target Agent is excluded because
the delete transaction owns its orderly disposal; another live Agent may still
publish a reference to a shared attachment or workspace file.

This is a read-only capability preflight, not a lock or a deletion guarantee.
The UI uses it to avoid showing a checkbox that is already known to be
unavailable. prepareAttachmentCleanup() repeats the authoritative checks
under the per-session operation lock, takes write handles for other Sessions,
and verifies that the inventory did not change before unlinking anything.
Missing IDs, duplicate IDs, pending uploads, unreadable inventories, or Host
services that cannot prove idleness all disable the option. Calls to
describe() without a Session ID (for example, the Trash footer) intentionally
do not advertise per-Session file cleanup.

## Live Agent ownership

DSH 0.3 can expose different Cordis-injected `AgentRegistry` instances to
different plugin scopes. The live Agent returned by
`SessionController.resolveAgent()` is resumed through the registry retained
by its internal `ApiSessionAgentController`, not necessarily the registry
injected directly into this plugin. DSH assigns that controller during the
Service's asynchronous `init()`, which can happen after this plugin is
constructed. The plugin's injected `SessionController` can also be a
scope-specific Cordis view, so Session Delete resolves the root Host
`SessionController` first and uses the injected view only as a fallback. Both
the service and its `AgentRegistry` are read through active and non-strict
Cordis lookups. The plugin observes both controller slots and retries binding
when the Host emits `ready` and immediately before live disposal. This keeps
handle tracking attached to the registry actually used by the Web Host while
retaining fail-closed behavior if the exact owner cannot be observed.

The Host therefore observes the Session Controller-owned registry's public
`create()`, `resume()`, and `createFromData()` methods and retains the exact
`AgentHandle` returned to that owner. Deletion calls only that handle's
`dispose()`; it never infers teardown authority from a bare Agent, calls
private registry detach methods, or treats `agent/disposed` as a teardown
capability. The injected local registry remains a fallback for Hosts without
a Session Controller owner.

If the Session Controller's owner context or the exact handle cannot be
observed, live deletion fails closed before moving the durable artifact. This
is deliberate: a partial AgentRegistry detach could leave a loop, writer, or
scoped provider alive while the Session file is moved. The browser may retry
after the Agent is released or the Host is restarted.


## Audit trail integrity

The trail is also capped at 1 MiB on disk, and each serialized record
is limited to 8 KiB. Failed delete and purge records include the stable error code
and, when a filesystem removal was attempted, the actual bounded attempt count.
The trail remains metadata-only and never stores file contents or absolute paths. Appends that would exceed either budget are skipped
without affecting the Session mutation. Reads enforce the same 1 MiB ceiling
using a bounded file-handle read, including when another process appends while
the file is being read.

The metadata-only audit trail is still a filesystem write surface. Before
reading or writing it, the Host requires the Trash root to be a real directory
and the audit entry to be a regular file with a single hard link; symbolic
links, special files and hard-linked targets are rejected. Appends use an
opened file handle and \`O_NOFOLLOW\` where the platform exposes it, then verify
the opened descriptor before writing. Newly created audit files use mode
\`0600\`. Trimming writes a uniquely named, exclusively created temporary file
and atomically renames it into place instead of truncating a path that could
have been redirected. Audit failures remain fail-soft and never turn a
completed Session deletion into a reported failure.


## Trash transaction metadata

Trash manifests are capped at 256 KiB and copy/restore markers at 16 KiB.
Readers open these files without following a final-component symlink where the
platform supports it, verify a regular single-link file through its descriptor,
and read with a fixed buffer plus a one-byte growth sentinel. The Trash entry
itself must be a real direct child of the configured Trash root.

Trash manifests begin in a durable `preparing` state. The source snapshot and
`.copying` marker are written before the manifest is atomically advanced to
`moving`; artifact relocation cannot begin before that transition. A crash in
the earlier gap is therefore distinguishable from a committed Trash move:
recovery discards only a preparing entry with no restore marker, no Trash-side
artifact, and a still-existing original path verified inside the Session Store.
If `.copying` exists but the original is still authoritative and no artifact
was promoted, recovery discards only the uncommitted Trash entry. Unverifiable
states remain preserved.

Restore-pending metadata is written through an exclusively created temporary
file and an atomic rename. It records the restored artifact's device/inode and
object type; an accounting retry refuses to discard the Trash record if the
original target has since been replaced. The .restoring marker remains until
reattachment succeeds or the pending manifest has been durably committed. If
that manifest write fails, the marker is retained so an in-process retry still
has the source and destination identities. A restore marker records the source
identity before a move and, for cross-device copies, records the promoted
destination identity before removing the source. An unreadable, oversized,
linked or otherwise unsafe existing manifest is preserved rather than treated
as missing and reconstructed. This keeps recovery fail-closed and avoids
following a local filesystem redirection into unrelated files.

The per-process lock's `.owner.json` metadata is limited to 4 KiB and uses the
same bounded, descriptor-based reader. An oversized or replaced owner record
is treated as unverifiable, so the lock is never reclaimed based on partial or
untrusted metadata.

Cross-device restore recovery compares the Trash-side and restored artifact
trees without loading whole files or materializing complete directory listings.
Regular files are compared in 64 KiB chunks with descriptor/path identity checks;
one comparison is limited to 10,000 entries and 128 directory levels. If a tree
exceeds either budget or changes during comparison, recovery fails closed and
preserves both copies for inspection.

Trash listing uses incremental directory iteration and examines at most 500 raw
entries, including junk and non-directory entries. Permanent deletion with a
held POSIX Host write lease collects at most 10,000 child names before removing
anything; an oversized directory is refused without partially clearing it.

## Delete transaction

The public delete(sessionId) call is serialized through a per-session
operation lock. The operation follows this order:

1. Resolve the live session or read its stored header. A malformed or
   unreadable record is not treated as a missing session.
2. Ask the Host activity pipeline whether work is still running. Refuse a
   busy conversation before changing files or workspace state.
3. Preflight the provider's per-Session artifact locator against the
   trusted store root and symlink boundaries. On handle-based Hosts, refuse
   layouts other than the verified JSONL artifact before stopping, flushing or
   detaching live Session state.
4. Count forked child sessions. They survive deletion and the UI can tell the
   user how many remain linked to the deleted parent.
5. Stop and flush live work, detach live session/agent state, then acquire the
   Host-native persistence write lease when the current Host exposes it.
6. Re-verify the locator while holding the write lease. In Trash mode, sample
   the owning workspace, display-slot anchor, pin and archive marks
   immediately before writing the Trash manifest; this includes Registry
   changes that complete during the stop/lease steps. Then move the artifact
   to Trash, or remove its durable log in permanent mode.
7. Release the Host write lease and workspace membership/pin/archive
   state. Retain the session-list projection (including the title) while the
   artifact is recoverable in Trash, so Restore can rebuild the original row.
   Clear the projection and re-check for late checkpoint writes only after
   permanent deletion, manual Purge or retention expiry.
8. Notify the browser when the Host does not already emit the live-session
   removal event.
9. Append a metadata-only audit record and return the actual outcome.

The artifact move is the durable commit point. A failure before it must leave
workspace accounting untouched. Once the artifact has moved, later cleanup and
the stored-session removal announcement are best-effort; failures are logged
and audited as partial rather than misreported as failed file deletion.

Before an irreversible removal is reported as successful, the Host verifies that
the target path is absent. If the remover resolves while the path remains, or
the Host cannot verify absence, the operation fails closed and leaves workspace
accounting intact. This postcondition failure is not retried because the path
may have been replaced by a different artifact.

### Storage path rules

- The Host store's own root is the trust anchor. Never derive the root from
  the target being deleted.
- Only known locator kinds are accepted: dir, file and the shipped JSONL
  layout (jsonl).
- A JSONL log is inside a per-session directory; widening it to that directory
  is allowed only for the verified shipped layout.
- Normalized paths and filesystem-resolved existing ancestors are checked.
  A symlink that resolves outside the store root is refused.
- If the persistence provider cannot expose a trusted root, destructive
  operations fail closed.
- Final-component symbolic links are treated as filesystem entries (including when dangling); path-existence checks use `lstat` rather than following them.
- Trash is a sibling of the session store by default, not a child of it. The
  Host's project scanner treats directories under the session root as project
  candidates.

The locator and path checks run twice: as a read-only preflight before any live
Session is stopped or detached, then again under the Host write lease directly
before the artifact is moved or removed. This prevents an unsupported provider
or unsafe path from leaving a live Session stopped after a refused request.
On current handle-based Hosts, only the shipped JSONL artifact layout has a
verified deletion path. The upstream SQLite provider stores multiple Sessions
in one shared database and has no per-Session deletion/retention API; never
unlink its database as a substitute for a Session delete.

## Trash, restore and purge

Trash is the default mode. The session artifact and a manifest are moved into
a Trash entry. The manifest stores enough information to attempt a faithful
restore, including the original path, timestamp, session header, child
metadata and workspace accounting. The configurable retention window defaults
to seven days.

Restore validates the recorded destination against the store root before
moving anything. It then restores the artifact and replays workspace
accounting. When the Host cannot reattach the session, the response explicitly
reports a partial restore and leaves a retryable accounting-pending entry.
A repeated restore finishes the accounting step instead of moving the files a
second time.

Permanent deletion can be selected in configuration or used as an escalation
from a trashed item. In permanent mode the dialog presents an explicit final
destructive-action click; the Trash manager separately requires the exact
full session ID to be typed before purging an item. POSIX JSONL deletion
preserves the empty session.lock inode while a Host write handle owns it;
this is a persistence-provider invariant, not disposable plugin metadata.

Retention cleanup is bounded per sweep. Startup recovery is also bounded and
preserves ambiguous source/destination states rather than guessing which copy
is authoritative.

## Synchronization boundaries

Two independent mechanisms protect a destructive operation where supported:

- The plugin's filesystem lock serializes cooperating plugin instances that
  share the same canonical store path on one host and local filesystem.
- A Host-native persistence write lease prevents deletion/move while another
  Harness writer owns the session artifact, on Hosts that expose the
  handle-based sessionPersistence.open(sessionId, 'write') API.

These are not distributed locks. Network filesystems, multiple hosts,
non-cooperating writers and PID namespace mismatches are outside the plugin
lock guarantee. The Host's Workspace Registry has its own per-instance write
queue, but the current public API does not expose a transaction/lock that spans
the plugin's accounting snapshot and its later detach/unpin/unarchive calls.
The snapshot is therefore taken as late as possible, but an in-flight Registry
write or a mutation from another Harness process can still race it.

Restore has a separate known race boundary: the current persistence API
cannot reserve a missing destination session id. If another process creates
the same id before atomic promotion, Restore refuses the promotion and
preserves both artifacts. That is collision protection, not a reservation
protocol.

## Attachment boundary

Deleting a session artifact does not unlink uploaded attachments or workspace
files. Harness attachments are content-addressed and may be shared by several
sessions. Session Delete invokes the optional Host callback
`fileUploads.onSessionPermanentlyPurged(sessionId)` only after permanent-mode
delete, explicit Trash purge, or retention sweep has removed the Session
artifact. Trash and Restore preserve owners. If the callback fails, the plugin
logs the failure and leaves a conservative stale owner; the already-completed
Session deletion remains successful. When supported cleanup fails, the
successful delete/purge audit record is marked `partial`; absence of the
optional callback is not treated as a failure. The callback releases ownership
records only; it does not unlink provider objects. The inspected Harness upstream
baseline does not include the matching SQLite ledger or owner-release adapter,
so the optional callback is a no-op there. See [Attachment lifecycle](attachment-lifecycle.md),
the [reference-aware GC RFC](attachment-gc-rfc.md), and the [Host Attachment
Reference API Proposal](host-attachment-reference-api-proposal.md).

## Trash manager UI

The browser registers one entry in the Host sidebar's sidebar.footer.action
slot, which renders above Settings. It is hidden unless describe() reports
canListTrash: true. The count comes from the Host's refreshed Trash index and
is resynchronized after deletes and manager refreshes.

The manager reads listTrash(), whose browser-facing projection contains the
trash entry ID, session ID, optional saved display title, deletion timestamp,
and optional restore state. Each directory scan is bounded to 500 raw entries
and 16 MiB of aggregate manifest data; if the byte budget is exceeded or a
manifest changes during inspection, the Host aborts the listing rather than
presenting a partial inventory as complete. The Host never sends
originalPath across the Gateway: that filesystem path remains private
transaction metadata. The display title is bounded metadata captured at
delete time; older entries without one fall back to the session ID. Search is
client-side over both title and session ID. Restore reuses the same Host
endpoint and refreshes the session catalog; an accounting-pending entry can
retry the workspace attachment without moving its artifact again.

The manager supports selecting individual rows or all currently visible search
results. Bulk restore and bulk purge run sequentially in the order shown by the
Host listing. A bulk purge has its own final confirmation and excludes entries
whose workspace reattachment is still pending. Fully completed items are
removed from the selection; failed items and partial restores remain selected
for retry. A user may stop a running batch after its current Host transaction
settles, leaving unprocessed items selected. Search is disabled while a batch
is active, and changing the query while idle clears the selection so hidden
entries cannot be acted on accidentally. A single-item permanent purge still
requires the exact full session ID; batch purge uses the separate count-based
confirmation.

The Trash manager is exposed as a modal dialog with labelled title and
description, initial focus, a Tab/Shift+Tab focus trap, Escape-to-close while
idle, and focus restoration to the sidebar opener. It cannot be dismissed
while a Host mutation is active. The manager refreshes the list after
successful mutations. listTrash() runs the Host retention sweep, so listing is
also the point at which expired items may be removed.

## Error and UI behavior

The Host returns stable codes for busy sessions, locked writers, missing or
unreadable sessions, unsafe paths, unavailable Trash, I/O failures and
conflicts. The browser maps these codes to both English and Chinese copy.
Unknown errors use a fallback message rather than hiding the failure.

The confirmation dialog has distinct checking, pending, error, completed,
restore and purge states. Permanent mode requires an explicit final
destructive-action click. The Trash manager has loading, empty, filtered-empty,
action-pending, per-item and batch progress, partial-restore, cancellation and
failure states; load failures are never presented as an empty Trash. A single
purge requires typing the exact full session ID, while bulk purge requires a
separate explicit count-based confirmation. Its modal semantics, focus trap,
Escape handling and focus restoration are covered by client regression tests.
The fallback dialog must only dismiss on an actual backdrop click; clicks on
its content must not bubble into a close action.

## Attachment reference contract model

The test-only `AttachmentReferenceModel` and its conformance scenarios live in
`test/helpers/attachment-reference-model.mjs` and
`test/attachment-reference-contract.test.mjs`. They pin lease transfer,
Session/fork/Trash/purge ownership, read leases, hard-link mismatches, index
completeness, mutation barriers and dry-run behavior. This is an in-memory
semantic reference model only; it is not loaded by the plugin and does not
prove real filesystem or cross-process correctness. See
[Attachment reference contract tests](attachment-reference-conformance.md).

## Tests

- `npm run check`: syntax-checks Host, browser, E2E fixtures, and the reference model/tests.
- `npm run test:attachment-contract`: runs the attachment reference conformance scenarios only.
- `npm test`: runs the Host deletion/recovery, browser dialog, and attachment contract tests.
- The GitHub Actions matrix runs the unit suite on Linux, Windows and macOS
  across Node 22, 24 and 26.
- The two-process integration job checks the native write lease and
  restore/create collision behavior against pinned Harness versions. This is
  persistence-layer integration coverage, not a full Desktop/Web launch test.
