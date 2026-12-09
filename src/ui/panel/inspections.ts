/**
 * The panel's read-only questions: registry search, a package's details, "why
 * is this installed", duplicate versions, the license summary, release notes,
 * and the branch comparison.
 *
 * Split from `PanelManager` along the line that matters — nothing here writes
 * anything. These handlers read the last scan, ask a registry or the local
 * filesystem, and post an answer back; none of them can change a manifest, run
 * a command, or touch a terminal. What stays behind in the manager is the half
 * that can, which is also the half that has to confirm before it acts.
 *
 * Every request here is cancellable and supersedes its predecessor, so the
 * controllers live here too rather than being reached back into.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { fetchChangelog } from '../../core/changelog.js';
import {
  collectVersionsFrom,
  diffLockfileVersions,
  explainDependency,
  lockfilePathFor,
  mergeSharedLockfiles,
} from '../../core/depGraph.js';
import { describeError } from '../../core/errors.js';
import { HttpError } from '../../core/http.js';
import { buildLicenseSummary } from '../../core/licensePolicy.js';
import type { HostMessage } from '../../core/protocol.js';
import { canLookupDependency } from '../../core/registryAccess.js';
import type { Scanner, ScanResult } from '../../core/scanner.js';
import type { Dependency, Ecosystem, ProjectGroup } from '../../core/types.js';
import { registryNameOf } from '../../core/vocabulary.js';
import {
  findDependency,
  indexInstalledPackages,
} from '../../core/webviewRequests.js';
import { collectProjectDuplicates } from '../../core/workspaceInspections.js';
import type { ProviderContext } from '../../providers/provider.js';
import { PROVIDERS, providerFor } from '../../providers/registry.js';
import { mapWithConcurrency } from '../../providers/shared/concurrency.js';
import { findSingleRepository, gitFileReader, pickRef } from '../gitDiff.js';

/**
 * How many projects a workspace-wide local check looks at concurrently.
 *
 * These read and parse lockfiles, and the dependency diff also spawns `git
 * show` per project, so an unbounded `Promise.all` over a large monorepo was a
 * burst of dozens of parallel multi-megabyte parses and subprocesses. Matches
 * the fan-out the license check already uses.
 */
const LOCAL_SCAN_CONCURRENCY = 6;

export class PanelInspections implements vscode.Disposable {
  private readonly searches = new Map<string, AbortController>();
  /** The in-flight "why is this installed" resolution, if any. */
  private whyRequest: AbortController | undefined;
  private detailsRequest: AbortController | undefined;
  private changelogRequest: AbortController | undefined;
  /** The in-flight workspace-wide license check, if any. */
  private licenseRequest: AbortController | undefined;
  /**
   * The in-flight duplicate-version check, if any.
   *
   * It reads only the local filesystem, so there is no request to call off —
   * but there is still a *result* to suppress once the user has asked a second
   * time, which is what the other two panels already used their controller for.
   */
  private duplicatesRequest: AbortController | undefined;
  /** The in-flight dependency diff, if any. */
  private diffRequest: AbortController | undefined;

  constructor(
    private readonly ctx: ProviderContext,
    private readonly scanner: Scanner,
    private readonly post: (message: HostMessage) => void,
    /** The last scan, read fresh on each call rather than captured once. */
    private readonly latest: () => ScanResult,
    /** Records which row the drawer last opened, for command-palette actions. */
    private readonly onSelected: (depKey: string) => void,
  ) {}

  private findDependency(
    depKey: string,
  ): { group: ProjectGroup; dep: Dependency } | undefined {
    return findDependency(this.latest(), depKey);
  }

  private searchSources = new Map<string, string | undefined>();

  canInstallSearchResult(
    ecosystem: Ecosystem,
    name: string,
    version: string | null,
  ): boolean {
    const key = JSON.stringify([ecosystem, name, version]);
    return (
      this.searchSources.has(key) &&
      this.searchSources.get(key) === undefined &&
      this.ctx.registryOverride(ecosystem) === undefined
    );
  }

  searchResultRegistry(
    ecosystem: Ecosystem,
    name: string,
    version: string | null,
  ): string | undefined {
    const source = this.searchSources.get(
      JSON.stringify([ecosystem, name, version]),
    );
    return source && this.ctx.registryOverride(ecosystem) === source
      ? source
      : undefined;
  }

  async handleSearch(
    query: string,
    ecosystem: Ecosystem | 'all',
    requestId: string,
  ): Promise<void> {
    // Supersede any in-flight search — the user has typed since.
    for (const [id, controller] of this.searches) {
      controller.abort();
      this.searches.delete(id);
    }

    this.searchSources.clear();
    const registryAtSearch = new Map(
      PROVIDERS.map((provider) => [
        provider.id,
        this.ctx.registryOverride(provider.id),
      ]),
    );
    const controller = new AbortController();
    this.searches.set(requestId, controller);

    try {
      const { results, failed } = await this.scanner.search(
        query,
        ecosystem,
        controller.signal,
      );

      /*
       * Annotate anything already present in a loaded manifest so the UI can
       * offer "uninstall" instead of "install".
       *
       * Indexed once rather than re-walked per result. This used to scan every
       * group and every dependency for each of up to 25 results across seven
       * ecosystems, so a workspace with a few thousand packages did close to a
       * million comparisons on every keystroke-driven search — for an answer
       * that is one map lookup.
       */
      const installedByPackage = indexInstalledPackages(this.latest().groups);

      for (const result of results) {
        const matches = installedByPackage.get(
          `${result.ecosystem}::${result.name}`,
        );
        if (matches && matches.length > 0) {
          result.installedIn = matches;
        }
      }

      if (!controller.signal.aborted) {
        // Nothing came back and nothing succeeded: that is a failure, not an
        // empty result set, and saying "no packages found" would be a lie.
        if (results.length === 0 && failed.length > 0) {
          this.post({
            type: 'searchError',
            requestId,
            message: `Could not reach ${failed.map(registryName).join(', ')}. Check your connection and try again.`,
          });
          return;
        }
        for (const result of results) {
          this.searchSources.set(
            JSON.stringify([
              result.ecosystem,
              result.name,
              result.version || null,
            ]),
            registryAtSearch.get(result.ecosystem),
          );
        }
        this.post({ type: 'searchResults', requestId, results, failed });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.post({
          type: 'searchError',
          requestId,
          message: describeError(error),
        });
      }
    } finally {
      this.searches.delete(requestId);
    }
  }

  async handleDetails(depKey: string): Promise<void> {
    const found = this.findDependency(depKey);
    if (!found) return;

    // The webview requests details whenever a row opens, which makes this the
    // host's view of "what is selected" for command-palette actions.
    this.onSelected(depKey);

    this.detailsRequest?.abort();
    const controller = new AbortController();
    this.detailsRequest = controller;
    try {
      const meta = await this.scanner.fetchDetails(
        found.dep,
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        this.findDependency(depKey)?.dep !== found.dep
      )
        return;
      if (meta) {
        // Preserve any deprecation notice the version lookup already found.
        found.dep.meta = {
          ...meta,
          deprecated: meta.deprecated ?? found.dep.meta?.deprecated,
        };
        // Deliberately not a full `state` push: replacing the whole list would
        // re-sort it, and a row that gains a size while the table is sorted by
        // Size would move out from under the user who just clicked it.
        this.post({ type: 'depDetails', depKey, meta: found.dep.meta });
      }
    } catch (error) {
      if (!controller.signal.aborted)
        this.post({ type: 'error', message: describeError(error) });
    }
  }

  async handleWhy(depKey: string): Promise<void> {
    const found = this.findDependency(depKey);
    if (!found) return;

    // Clicking through rows quickly would otherwise leave every earlier
    // resolution running, and the registry fallback is the slowest call in the
    // extension.
    this.whyRequest?.abort();
    const controller = new AbortController();
    this.whyRequest = controller;

    try {
      const result = await explainDependency(
        found.dep,
        this.ctx,
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        this.findDependency(depKey)?.dep !== found.dep
      )
        return;
      this.post({
        type: 'whyTree',
        depKey,
        roots: result.roots,
        source: result.source,
        partial: result.partial,
      });
    } catch (error) {
      // A superseded request is the expected outcome of clicking the next row,
      // not something to put in front of the user.
      if (controller.signal.aborted) return;
      this.post({ type: 'error', message: describeError(error) });
    }
  }

  /**
   * Checks every project's lockfile for packages resolved at more than one
   * version at once.
   *
   * Unlike `handleWhy` this touches only the local filesystem, so there is no
   * request to abort — but a second ask still supersedes the first, because
   * otherwise a slow answer can land after the panel has been closed and
   * reopened and overwrite the newer one.
   */
  async handleDuplicates(requestId: string): Promise<void> {
    this.duplicatesRequest?.abort();
    const controller = new AbortController();
    this.duplicatesRequest = controller;

    try {
      const snapshot = this.latest();
      const results = await collectProjectDuplicates(
        snapshot.groups,
        this.ctx,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (this.latest() !== snapshot) {
        this.post({ type: 'panelRequestFailed', requestId });
        return;
      }
      this.post({ type: 'duplicateVersions', requestId, results });
    } catch (error) {
      if (controller.signal.aborted) return;
      // The panel has a spinner running; it needs telling, not just the banner.
      this.post({
        type: 'panelRequestFailed',
        requestId,
        message: describeError(error),
      });
    }
  }

  /**
   * Fetches license metadata for every unique package across the workspace
   * and groups them against the configured allow/deny list.
   *
   * Unlike `handleDuplicates` this does reach the network — once per unique
   * package — so, like `handleWhy`, a second request supersedes the first
   * rather than letting both race to post a result.
   */
  async handleLicenses(requestId: string): Promise<void> {
    this.licenseRequest?.abort();
    const controller = new AbortController();
    this.licenseRequest = controller;

    try {
      const snapshot = this.latest();
      const unique = new Map<string, Dependency>();
      for (const group of snapshot.groups) {
        for (const dep of group.dependencies) {
          const key = JSON.stringify([
            dep.ecosystem,
            dep.source,
            registryNameOf(dep),
            dep.installed,
          ]);
          unique.set(key, dep);
        }
      }

      const packages: Array<{ name: string; license: string | undefined }> = [];
      await mapWithConcurrency([...unique.values()], 6, async (dep) => {
        if (controller.signal.aborted) return;
        const name = registryNameOf(dep);
        const exact =
          dep.versionResolution?.confidence === 'exact' && dep.installed;
        let license: string | undefined;
        if (exact && canLookupDependency(dep, this.ctx)) {
          try {
            const meta = await providerFor(
              dep.ecosystem,
            ).fetchVersionMetadata?.(name, exact, this.ctx, controller.signal);
            license = meta?.license;
          } catch {
            // Unavailable evidence stays unknown.
          }
        }
        packages.push({ name: exact ? `${name}@${exact}` : name, license });
      });

      if (!controller.signal.aborted && this.latest() !== snapshot) {
        this.post({
          type: 'panelRequestFailed',
          requestId,
          message: 'The workspace scan changed. Refresh the license summary.',
        });
        return;
      }

      if (controller.signal.aborted) return;

      const config = vscode.workspace.getConfiguration('orizzonte');
      const summary = buildLicenseSummary(packages, {
        allow: config.get<string[]>('licenseAllowList', []),
        deny: config.get<string[]>('licenseDenyList', []),
      });
      this.post({ type: 'licenseSummary', requestId, summary });
    } catch (error) {
      if (controller.signal.aborted) return;
      this.post({
        type: 'panelRequestFailed',
        requestId,
        message: describeError(error),
      });
    }
  }

  /**
   * GitHub releases between a dependency's installed and target version.
   *
   * `entries: undefined` covers "not a GitHub repository" and "details
   * have not been fetched yet, so there is no repository to check" — both
   * are "nothing to show", not a failure, so neither posts an `error`.
   */
  async handleChangelog(depKey: string): Promise<void> {
    const found = this.findDependency(depKey);
    if (!found) return;

    this.changelogRequest?.abort();
    const controller = new AbortController();
    this.changelogRequest = controller;
    const repository = found.dep.meta?.repository;
    const target = found.dep.latest;
    if (!repository || !target) {
      this.post({ type: 'changelogEntries', depKey, entries: undefined });
      return;
    }

    try {
      const entries = await fetchChangelog(
        repository,
        found.dep.installed,
        target,
        this.ctx,
        controller.signal,
        await githubToken(),
      );
      if (
        controller.signal.aborted ||
        this.findDependency(depKey)?.dep !== found.dep
      )
        return;
      this.post({ type: 'changelogEntries', depKey, entries });
    } catch (error) {
      if (controller.signal.aborted) return;
      // Into the drawer's own section, not the global banner: release notes
      // are a nicety for one package, and a rate limit is not an error in
      // anything the user did.
      this.post({
        type: 'changelogEntries',
        depKey,
        entries: undefined,
        error: changelogFailure(error),
      });
    }
  }

  /**
   * Compares every project's lockfile against a Git ref the user picks.
   *
   * The ref picker is a native quick-pick, not webview UI — the same reason
   * `orizzonte.updateAll`'s project picker is native — so this needs no
   * request/response round trip just to ask which ref, only to report back
   * once one is chosen (or nothing at all, if the picker was dismissed).
   */
  async handleDependencyDiff(requestId: string): Promise<void> {
    this.diffRequest?.abort();
    const controller = new AbortController();
    this.diffRequest = controller;

    const found = await findSingleRepository();
    if (!found.ok) {
      this.post({ type: 'notice', message: found.message });
      this.post({ type: 'panelRequestFailed', requestId });
      return;
    }

    const picked = await pickRef(found.repository);
    if (picked.status !== 'picked') {
      // A repository with nothing to compare against is worth saying out loud;
      // dismissing the picker is not, having been the user's own choice. Either
      // way the request is over and the panel must stop waiting on it.
      if (picked.status === 'none') {
        this.post({
          type: 'notice',
          message: 'This repository has no branches to compare against yet.',
        });
      }
      this.post({ type: 'panelRequestFailed', requestId });
      return;
    }
    const ref = picked.ref;

    try {
      const readAtRef = gitFileReader(found.repository, ref);
      // Bounded for the same reason the duplicate check is, and more so: each
      // group here spawns `git show` twice.
      const workingTree = this.lockfileScopedContext();
      const atRef = new Map<string, unknown>();
      const lockfiles = new Map<string, string | undefined>();
      const snapshot = this.latest();
      const results = await mapWithConcurrency(
        snapshot.groups,
        LOCAL_SCAN_CONCURRENCY,
        async (group) => {
          const dir = path.dirname(group.manifestPath);
          const stopAt = workingTree.workspaceRootFor(dir);
          lockfiles.set(
            group.manifestPath,
            await lockfileOf(group.manifestPath, group.ecosystem, workingTree),
          );
          const [before, after] = await Promise.all([
            collectVersionsFrom(dir, group.ecosystem, readAtRef, stopAt, {
              store: atRef,
              namespace: 'diff-before',
            }),
            collectVersionsFrom(
              dir,
              group.ecosystem,
              (absolutePath) => workingTree.readFile(absolutePath),
              stopAt,
              workingTree.lockfileMemo && {
                store: workingTree.lockfileMemo,
                namespace: 'diff-after',
              },
            ),
          ]);
          return {
            manifestPath: group.manifestPath,
            projectLabel: group.label,
            ecosystem: group.ecosystem,
            ...diffLockfileVersions(before, after),
          };
        },
      );

      if (controller.signal.aborted) return;
      if (this.latest() !== snapshot) {
        this.post({ type: 'panelRequestFailed', requestId });
        return;
      }
      this.post({
        type: 'dependencyDiff',
        requestId,
        ref,
        results: mergeSharedLockfiles(results, (result) =>
          lockfiles.get(result.manifestPath),
        ),
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      this.post({
        type: 'panelRequestFailed',
        requestId,
        message: describeError(error),
      });
    }
  }

  /**
   * A context carrying a memo shared by one panel request's lockfile reads.
   *
   * The panel's own context is long-lived, so it deliberately has none: a memo
   * of file contents that outlived the request would be a cache nobody
   * invalidates. Each request gets a fresh one instead.
   */
  private lockfileScopedContext(): ProviderContext {
    return { ...this.ctx, lockfileMemo: new Map<string, unknown>() };
  }

  /** Drops a search the user has moved on from. */
  cancelSearch(requestId: string): void {
    this.searches.get(requestId)?.abort();
    this.searches.delete(requestId);
  }

  /** Calls off every request whose answer nobody is waiting for any more. */
  invalidateDetails(): void {
    this.whyRequest?.abort();
    this.detailsRequest?.abort();
    this.changelogRequest?.abort();
  }

  abortInFlight(): void {
    this.invalidateDetails();
    this.licenseRequest?.abort();
    this.duplicatesRequest?.abort();
    this.diffRequest?.abort();
    for (const controller of this.searches.values()) controller.abort();
    this.searches.clear();
  }

  dispose(): void {
    this.abortInFlight();
  }
}

/** The lockfile governing a project, through the sweep's shared memo. */
function lockfileOf(
  manifestPath: string,
  ecosystem: Ecosystem,
  ctx: ProviderContext,
): Promise<string | undefined> {
  const dir = path.dirname(manifestPath);
  return lockfilePathFor(
    dir,
    ecosystem,
    (absolutePath) => ctx.readFile(absolutePath),
    ctx.workspaceRootFor(dir),
    ctx.lockfileMemo && { store: ctx.lockfileMemo, namespace: 'lockfile-path' },
  );
}

/**
 * The token of a GitHub session VS Code already holds, if any.
 *
 * Silent: this never prompts, and returns nothing unless the user has already
 * signed in to GitHub in VS Code and allowed this extension to use it. Release
 * notes are not worth a sign-in dialog.
 */
async function githubToken(): Promise<string | undefined> {
  try {
    const session = await vscode.authentication.getSession('github', [], {
      silent: true,
    });
    return session?.accessToken;
  } catch {
    return undefined;
  }
}

/** What to say in the drawer when release notes could not be fetched. */
function changelogFailure(error: unknown): string {
  if (
    error instanceof HttpError &&
    (error.status === 403 || error.status === 429)
  ) {
    return 'GitHub’s rate limit was reached. Signing in to GitHub in VS Code raises it; otherwise try again later.';
  }
  return `Could not fetch release notes: ${describeError(error)}`;
}

/** The name users know a registry by, which is rarely our ecosystem id. */
function registryName(ecosystem: Ecosystem): string {
  const names: Record<Ecosystem, string> = {
    node: 'npm',
    python: 'PyPI',
    cargo: 'crates.io',
    golang: 'the Go module proxy',
    composer: 'Packagist',
    maven: 'Maven Central',
    gradle: 'Maven Central',
  };
  return names[ecosystem];
}
