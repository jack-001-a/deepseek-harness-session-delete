# Contributing

Thanks for improving Session Delete. Changes to deletion and recovery code are
security-sensitive: please keep the existing fail-closed behavior and add a
regression test for every behavior change.

## Development setup

- Node.js 22 or newer for the package unit suite. Real Harness 0.3.0-rc.2,
  0.3.0-rc.3 and 0.3.0-rc.4 integration requires Node.js 24.22.3+ (24.x) or 26.13.1+ (26.x), matching
  the upstream Harness engine range.
- npm (the project uses Node's built-in test runner and has no runtime dependencies).
- A local DeepSeek Harness checkout is only needed for the optional real
  persistence integration test; the normal unit suite uses test doubles.

Run the dependency-free checks:

    npm run check
    npm test

For a local coverage summary, run:

    npm run test:coverage

This uses Node's built-in V8 coverage instrumentation and does not install a
coverage package or change the runtime dependency graph. CI reports coverage
across the supported Node.js and operating-system matrix. Windows on Node.js 26
runs the same full test suite without coverage instrumentation because the
upstream reporter currently fails on an empty temporary coverage file there. Treat the report as a
trend and gap-finding aid: coverage percentages alone do not establish that
filesystem safety, crash recovery or concurrency behavior is correct. Keep
regression tests focused on observable invariants and failure paths.

`npm run check` also validates package entry points and published assets,
English/Chinese package metadata parity, explicit GitHub Actions permissions,
and full-commit-SHA pinning for external workflow actions.

The project uses ESM and node:test. The workflow-reference and npm export-path
predicates are independently covered by `test/project-contracts.test.mjs` so
changes to supply-chain and package-boundary checks are regression-tested.

Node browser-component tests load the actual client.js registration and dialog
code with a minimal React stand-in. Host-side tests exercise the real service
against temporary directories and fake Cordis/persistence services.

The optional Chromium visual contract reads the injected CSS from client.js
and checks the Host Modal layout at desktop and mobile sizes, in light and dark
themes. To run it locally:

    npm install --no-save --package-lock=false playwright@1.65.1
    npx playwright install chromium
    npm run test:browser

This is a CSS/DOM layout contract, not a full Harness Desktop/Web end-to-end
test.

The real Harness Web UI lane is run in CI against pinned
0.2.3-alpha.2, 0.3.0-rc.2, 0.3.0-rc.3 and 0.3.0-rc.4 checkouts. The two-process
persistence matrix also covers 0.2.2-rc.4, 0.2.2-rc.5, 0.2.3-alpha.2,
0.2.3-alpha.4, 0.3.0-rc.2, 0.3.0-rc.3 and 0.3.0-rc.4. The UI lane
installs this package into a temporary real Profile and drives Chromium
through the sidebar delete action, the Host confirmation Modal, Trash listing
and Restore. To run it locally, prepare the matching Harness checkout (install
dependencies, run the official `pnpm run build:artifacts` pipeline, and
install Chromium), then run:

    DSH_HARNESS_ROOT=/path/to/deepseek-harness node scripts/run-harness-session-delete-ui-e2e.mjs

## Pull request checklist

Before opening a pull request:

- [ ] Keep the Host and browser behavior consistent with the README.
- [ ] Add regression coverage for changed behavior, including failure paths.
- [ ] Update both en and zh dictionaries when UI copy changes.
- [ ] Preserve session-store root checks, symlink checks and fail-closed
      handling of unknown persistence layouts.
- [ ] Do not delete attachments or workspace files without a Host-owned,
      reference-aware capability; see docs/attachment-lifecycle.md.
- [ ] Update CHANGELOG.md under Unreleased.
- [ ] Run npm run check and npm test.
- [ ] Run npm run test:browser when changing dialog CSS or responsive behavior.
- [ ] Explain any unverified Harness versions or platform-specific behavior.

## Persistence and safety changes

Treat the move of a session artifact as the durable commit point. Do not
release workspace accounting before that operation succeeds. Any recovery
logic must distinguish an artifact known to belong to the transaction from an
unrelated file at the same path. If ownership cannot be proved, preserve both
copies and report a conflict.

The per-session filesystem lock is a local coordination mechanism, not a
distributed lock. Do not widen its guarantee in documentation or code without
adding a Host-level primitive and multi-process tests.

Never include conversation transcripts, upload bytes, access tokens, private
workspace paths or other personal data in logs, test fixtures, issues or pull
requests. Redact diagnostics before sharing them.

## Commit and review style

Use focused commits with conventional prefixes such as fix:, feat:, test:,
docs: and ci:. Keep unrelated formatting or dependency churn out of behavior
changes. A pull request should state the user-visible change, the safety
implications, the tests run and known limitations.
