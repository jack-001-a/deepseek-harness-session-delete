# Attachment and workspace-file lifecycle

## Default deletion behavior

Deleting a conversation normally moves its Session artifact into the plugin's
recoverable Trash. Uploaded attachments and workspace files are retained.

The delete dialog offers an unchecked **Also delete files uploaded or generated
in this chat** option only when the Host exposes all of the capabilities this
implementation needs: the inspected local attachment provider, the three
public upload methods, Session persistence listing/flush/write handles, and
the six tracked workspace FileSystem methods.

Selecting that option changes the confirmation to **Delete chat and files**.
It is an irreversible operation: **Move to Trash** is disabled, because the
attachments and workspace files cannot be restored from the Session Trash.

## Uploaded attachments

Harness stores image and generic-file bytes separately from the Session log.
Session events carry durable references; several Sessions may refer to the
same content-addressed object. Generic files also have a canonical object and
one or more display-name aliases.

For the opt-in path, Session Delete:

1. Flushes the Session persistence provider and reads the target Session's
   complete event history (or the live Session event snapshot).
2. Captures completed results from the public `fileUploads.upload`,
   `uploadStream`, and `uploadImageStream` methods, including their staged
   file/image references. A still-pending upload for the target Session blocks
   the operation.
3. Lists stored Sessions and opens write handles for other cold Sessions while
   it builds the reference inventory. Another live Agent, any remaining Trash
   entry, an invalid inventory, or a changed Session list blocks cleanup.
4. Uses the local provider's own `imageHostPath` and `fileHostPath` helpers,
   then checks that paths remain under the provider root, are regular
   non-symlink files, match the reference digest, and have the expected size
   and hard-link topology.
5. Removes an image object only when no other stored Session references it.
   For a generic file, it removes only the selected Session's unshared
   display-name alias; the canonical object is removed only when no other
   Session reference or unexplained hard link remains.

The plugin does not derive storage paths from an attachment ID. It uses the
provider's path helpers and then independently validates the returned path and
file identity before unlinking.

## Files created through Harness tools

The Host's `ctx.fs` service is instrumented for `writeText`, `writeBytes`,
`editText`, `patchText`, `moveFile`, and `deleteFile`. When an operation
carries a sandbox policy with a Session ID and writable root, the plugin tracks
the file's creator, subsequent Session writers, provider target key and
version.

A workspace file is eligible only when:

- it was created (not merely updated) by the Session being deleted;
- it remains inside a recorded writable root;
- no other tracked Session has subsequently written or read it; and
- the current provider version still matches the last tracked version.

Deletion uses the Host FileSystem `deleteFile` API with the recorded version
guard and sandbox policy. Existing files first observed through an update are
never claimed as chat-created.

## Deliberate limits

This is a conservative local-provider implementation, not a general filesystem
sweeper:

- Files created through shell processes, external plugins, other filesystem
  APIs, or before this plugin started tracking are not attributed to a Session
  and are retained. Reads performed outside the Host's `fs/observed` event are
  likewise not attributed.
- Workspace-file ownership records are process-local; they do not reconstruct
  historical creators after a Host restart.
- Shared attachment content and workspace files are retained. Files whose
  path, digest, version, hard-link count, owner set or Session inventory cannot
  be verified are retained and counted in the result.
- The operation refuses while another Session is live, while any Session
  remains in Trash, or while the target has an upload in progress.
- The current Harness API does not provide a global lifecycle barrier for
  Session creation in every external process. All processes writing the same
  store should load this plugin, and Session creation/forking should be idle
  during an opt-in deletion. The plugin rechecks the Session inventory during
  preparation and fails closed when it changes.
- Spill files and arbitrary temporary files remain under their owning Host
  subsystem's lifecycle; they are not deleted by this feature.

When preflight fails, no Session deletion is started. If the target was already
in Trash, the plugin attempts to return it to Trash before reporting the error.
The completion summary and audit record include removed, shared, and
unverifiable counts.

## Implementation boundaries

The implementation separates three responsibilities while keeping the public
imports used by the Host and tests stable:

- `attachment-reference-inventory.js` owns the bounded event-graph scanner,
  digest/reference validation, and the shared `AttachmentCleanupError`.
- `attachment-tracking.js` observes uploads and Harness FileSystem operations
  to record staged receipts, creators, subsequent owners, and version changes.
- `attachment-cleanup.js` coordinates the cross-Session inventory and performs
  provider-root, canonical-path, content-digest, and hard-link checks before
  deleting any object. It re-exports the inventory and tracking functions for
  callers that use the original module path.

These modules preserve the same conservative contract: tracking is provenance,
not deletion authority; an incomplete inventory or unverifiable file remains
untouched.

## Related design material

The [reference-aware attachment GC RFC](attachment-gc-rfc.md) describes the
remaining Host-wide provider-ledger and cross-process lifecycle requirements.
The [Host Attachment Reference API Proposal](host-attachment-reference-api-proposal.md)
documents the stronger provider-owned API that would eventually replace
plugin-side knowledge of the local provider layout. The
[executable attachment reference contract](attachment-reference-conformance.md)
contains the owner/lease conformance model.
