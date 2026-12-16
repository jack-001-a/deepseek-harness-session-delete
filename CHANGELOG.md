# Changelog

All notable changes to `@ybbmm/dsh-session-delete` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Add a dependency-free `npm run test:coverage` command using Node's built-in coverage instrumentation, and run the coverage-reporting test suite in the cross-platform CI matrix.

### Changed

- Prefer the public Harness 0.3 SessionPersistence snapshot location and provider config root; retain guarded 0.2 locator/root compatibility.
- Register the Session delete action through the structured `contextMenus` service, preserving the legacy Session-menu Slot as a fallback.
- Expand the declared Harness range through 0.3.0-rc.2 (with 0.2.2-rc.4 as the minimum because it ships the structured context-menu package) and include that client package in the browser injection list.

### Added

- Add unit coverage for 0.3 `stat().location` and `config.root` without a legacy locator.
- Add a pinned 0.3.0-rc.2 two-process persistence and real Web/Chromium UI lane to CI.

### Fixed

- Record actual filesystem-removal attempt counts in bounded audit metadata, including failed permanent deletes, manual purges and retention sweeps; test the full retry count.
- Mark successful deletions as partial in the audit trail when workspace, projection-cache or supported attachment-owner cleanup remains incomplete; distinguish an absent optional Host callback from a callback failure. Also keep stored-session deletion successful when its removal event listener throws, and audit that notification failure as partial.
