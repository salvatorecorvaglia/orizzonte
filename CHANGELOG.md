# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Pin `@types/vscode` to `1.150.0` to match the minimum supported VS Code
  version.
- Run macOS CI tests on Intel runners.
- Update `ignore` to `7.0.19`, `@tanstack/react-virtual` to `3.15.7`, and
  `ovsx` to `1.5.1`.
- Update pnpm to `12.31.0` and Biome to `2.6.12`, and add the Biome schema
  reference to `biome.json`.
- Configure Dependabot cooldowns, grouped minor and patch updates, and scoped
  commit messages.
- Fail release publication when `CHANGELOG.md` has no section for the release
  tag.

## [1.4.1] - 2026-12-22

### Added

- Add a GitHub Pages site with a preview of dependency management across
  multiple ecosystems.

### Changed

- Require Node.js `24.15.0` or later for the extension development environment.
- Update TypeScript to `7.1.2` and Playwright to `1.66.1`.
- Deploy the GitHub Pages site from `site/` with GitHub Actions.
- Update the extension logo and exclude the website from the VSIX package.
- Align `@types/vscode` with the minimum supported VS Code version, `1.107.0`.

## [1.4.0] - 2026-12-19

### Added

- Show persistent status when manifest discovery reaches a limit, files cannot be read, or registry data is unavailable. Include those states in exported reports.
- Add a multi-root workspace benchmark that measures scan time, lockfile reads, registry requests, and retained heap.

### Changed

- Check license policy against exact resolved versions when supported by registry metadata. Mark entries without version-specific evidence as unverified.
- Keep row actions in view in narrow webviews and use host-reported mutation capabilities to disable unsupported actions.
- Install Chromium in CI using the Playwright version resolved by the pnpm lockfile.
- Bound registry response reads and persistent cache writes by size.
- Update the extension logo assets and move them into `resources/`, updating
  the extension icon, README image, and packaging ignore rules.
- Expand `.gitignore` to exclude local runtime and deployment state, Playwright
  blob reports and caches, and agent tooling directories.
- Update VS Code type definitions to `1.150.0`, TanStack Virtual to `3.15.3`, Biome to `2.6.11`, Playwright to `1.66.0`, and Vite to `8.4.4`.
- Require successful CI for the tagged commit before building release artifacts, and skip ordinary CI jobs during release builds.

### Fixed

- Preserve Gradle artifact classifiers and extensions when updating a dependency version.
- Require matching importer evidence before attributing an npm workspace lockfile to a nested project, including when several projects share the cached lockfile.
- Isolate malformed manifests so healthy projects still appear, and apply the manifest limit after filtering ignored paths.
- Reject direct manifest edits when the dependency declaration has changed since the scan.
- Clear obsolete registry search results when the query changes and discard inspection replies from superseded scans.

### Security

- Recognize private registry mappings in Yarn configuration and keep those package names out of public lookups.
- Restrict registry bearer tokens to HTTPS.
- Check package source before automatic installation and again before dispatch. Support matching scoped npm registries and require manual installation when a custom source cannot be verified.

## [1.3.2] - 2026-12-02

### Changed

- Update pnpm to `12.23.0` in the extension and its Node.js test fixture.
- Update `ignore` to `7.0.17` and VS Code type definitions to `1.146.0`. Update React Virtual to `3.14.31`, Vite to `8.4.0`, and Vitest with V8 coverage to `5.1.2`.

## [1.3.1] - 2026-11-20

### Changed

- Update ignore to `7.0.16` and refresh the lockfile and dependency overrides.
- Update fast-xml-parser to `5.12.1`.
- Refresh extension packaging and frontend tooling, including vsce `4.1.1`, ovsx `1.4.0`, Playwright `1.65.1`, Vite `8.3.8`, Biome `2.6.8`, and Vitest with V8 coverage `5.1.1`, along with dependency overrides and the lockfile.
- Align VS Code type definitions with the supported extension API at `1.107.0`.
- Add weekly Dependabot checks for GitHub Actions and npm dependencies; refresh CI actions.
- Preserve tag-triggered CI runs, skip dependency audits during release checks, and set explicit CI and release timeouts.

### Fixed

- Run required CI checks for Markdown-only pull requests.
- Align the CI Playwright browser image and version check with the installed `1.65.1` dependency.

## [1.3.0] - 2026-11-06

### Added

- Cargo target-specific dependency discovery, with target context in the dependency table and package details.
- Performance benchmarks for scanning, version enrichment and cache usage, available through `pnpm benchmark`.

### Changed

- Dependency inspection now preserves separate lockfile resolution identities and resolved versions, marks incomplete paths as partial, and labels registry fallback trees as package dependencies.
- Reuse version calculations across matching dependency declarations and share concurrent Python index requests to reduce repeated work.
- Updated runtime dependencies, development tools and publishing dependencies.

### Fixed

- Track version-resolution evidence across lockfile formats so inferred or ambiguous versions are excluded from vulnerability audits.
- Preserve Python requirement extras, environment markers and group identities, and require manual edits when an automated mutation cannot safely target a declaration.
- Revalidate dependency declarations and related unsaved manifests and lockfiles before package-manager commands, including queued and bulk updates.
- Verify terminal working directories and shell quoting before execution, prevent overlapping terminal commands, and stop mutation batches when command completion is unknown.
- Keep bulk-selection controls available when filters hide every selected dependency, show the hidden selection count, and clear text, scope and status filters together.
- Apply HTTP deadlines to queueing, retries and response reads, preserve cancellation reasons, and measure cached responses in UTF-8 bytes.

### Security

- Suppress public registry lookups and audits for Python, Maven and Gradle dependencies whose repository configuration leaves their source uncertain.
- Override vulnerable transitive `glob` and `minimatch` versions in the test and packaging toolchains.

## [1.2.0] - 2026-10-28

### Added

- Explicit audit status, scope and skipped-dependency counts in the panel and exported reports, clarifying that audits cover declared dependencies at known resolved versions rather than the complete transitive inventory.
- Browser smoke tests for the webview, plus CI coverage on macOS and both the minimum supported and stable VS Code versions.

### Changed

- Updated runtime dependencies, development tools, Biome and VS Code publishing tools.
- Release workflows now reuse the CI quality checks before publishing.
- Update `ignore`, TanStack Virtual and Biome, and align VS Code type definitions with the minimum supported version.
- Move the extension icon to `assets/` and update the package inclusion rules.


### Fixed

- Manifest discovery now respects nested `.gitignore` rules, including anchored patterns and negations.
- Dependency mutations recheck Workspace Trust, verify command completion before applying follow-up manifest edits, and detect edits made while a command runs. Terminals without shell integration prepare commands for manual execution.
- Gradle updates target the matching configuration or version-catalog alias and reject ambiguous edits, including shared version references.
- Hardened manifest parsing, version-constraint handling and workspace lockfile resolution across ecosystems.
- Private-registry access checks now also cover package details, and authenticated registry caches are partitioned by credentials without storing tokens in cache keys.
- Incomplete OSV responses and dependencies without reliable resolved versions no longer appear as fully audited.
- Registry search ignores stale responses and cancels pending searches when leaving the panel; disabled toolbar actions are excluded from keyboard navigation.
- Make the shared-lockfile audit test portable across operating systems and correct font readiness waiting in the browser smoke test.

### Security

- Update the publishing toolchain overrides for `@azure/msal-node` to `7.1.0` and `serialize-javascript` to `7.1.3`.

## [1.1.0] - 2026-10-15

### Added

- Dependency source awareness: workspace, file, git and tarball specifiers are no longer treated as registry packages (looked up, audited or offered updates), so updating a `workspace:*` sibling can no longer replace it with a public package of the same name.
- Private registry support: Go module paths honour `GOPRIVATE`/`GONOPROXY`, npm scopes configured in `.npmrc` are recognised, and private names are never sent to the public registry, the Go module proxy or OSV.dev.
- Installed-version resolution read once from the governing lockfile per workspace member, instead of per-provider parsers (fixing monorepo members being told a sibling's resolved version).
- Toolchain detection inside workspaces now walks up to the root lockfile and `packageManager` field, so pnpm/Yarn/bun/uv members are no longer treated as npm/pip.
- Manifest editing fixes for Cargo dev/build dependencies, Poetry test/dev groups, and Maven property-based versions.
- Runtime validation of messages arriving from the webview at the host boundary.
- Performance work: unread response bodies are cancelled, Cargo uses the sparse index with throttling, startup payloads are compacted, Maven Central lookups are de-duplicated, and release notes are length-capped.
- Shared error-description helper (`describeError`/`isAbortError`) used across the host.

### Changed

- The Activity Bar view is now drawn and themed natively by VS Code (a launcher with Open/Search plus project links) instead of a hosted webview.
- Registry/config descriptions and viewsWelcome content expanded to document untrusted-workspace and Maven behaviour.
- Update commands now preserve the declared operator (e.g. `^1.2`, `>=2.28`) instead of pinning to an exact version, and workspace-wide checks are reported once rather than per member.
- Problem-panel diagnostics now follow the declaration line as the manifest is edited.

### Removed

- The webview-based sidebar provider (`src/ui/sidebarProvider.ts`) and its integration test, superseded by the native Activity Bar view.

### Fixed

- Monorepo lockfile parsing and importer resolution across npm, pnpm, Yarn, Cargo, Composer and Python lockfiles.
- Duplicate-version and dependency-graph findings no longer repeat for every member of a workspace.
- Audit, license-policy and registry-override handling hardened and covered by additional tests.

## [1.0.0] - 2026-09-23

### Added

- First implementation of Orizzonte.
