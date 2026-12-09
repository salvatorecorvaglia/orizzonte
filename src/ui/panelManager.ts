/**
 * Routes what the webview asks for, and owns everything that can change the
 * workspace: installs, updates, removals, and the confirmations in front of
 * them.
 *
 * Two collaborators hold the rest. `panel/webviewHost.ts` owns the panel
 * itself — lifecycle, the HTML shell and its CSP, and the one channel messages
 * go out on. `panel/inspections.ts` owns every read-only question: search,
 * details, "why is this installed", duplicates, licences, release notes and the
 * branch diff. The split is along what a handler is allowed to do, so the file
 * that can run a package manager stays small enough to read in one sitting.
 *
 * Security posture: the webview names a manifest by path rather than by an
 * opaque key, so `isKnownManifest` below is the trust boundary — nothing
 * becomes a command's cwd or an opened file without passing it. Package names
 * and versions are re-validated here too, however trustworthy the webview that
 * sent them looked.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { describeError } from '../core/errors.js';
import { findDeclaration } from '../core/findDeclaration.js';
import { canUseInstallRegistry } from '../core/installRegistry.js';
import type { MutationResult } from '../core/mutationBatch.js';
import { runMutationBatch } from '../core/mutationBatch.js';
import type { HostMessage, WebviewMessage } from '../core/protocol.js';
import type { Scanner, ScanResult } from '../core/scanner.js';
import type { Dependency, DepScope, ProjectGroup } from '../core/types.js';
import { compareVersions } from '../core/versions/index.js';
import { hasUpdate, isUpdatable } from '../core/vocabulary.js';
import {
  findDependency,
  isKnownManifest,
  resolveBulkUninstallTargets,
  resolveBulkUpdateTargets,
} from '../core/webviewRequests.js';
import type { ProviderContext } from '../providers/provider.js';
import { validateVersion } from '../providers/provider.js';
import { providerFor, providerForPath } from '../providers/registry.js';
import { DependencyMutator, type ToolchainCache } from './dependencyMutator.js';
import { PanelInspections } from './panel/inspections.js';
import { WebviewHost } from './panel/webviewHost.js';
import { TerminalRunner } from './terminalRunner.js';
import { openExternalUrl } from './webviewSecurity.js';

export class PanelManager implements vscode.Disposable {
  private readonly host: WebviewHost;
  private scanRevision = 0;
  private latest: ScanResult = {
    groups: [],
    manifestPaths: [],
    manifests: [],
    summary: {
      totalDependencies: 0,
      outdated: 0,
      vulnerable: 0,
      deprecated: 0,
      stale: false,
    },
  };
  private readonly terminal = new TerminalRunner();
  private readonly mutator: DependencyMutator;
  /** Everything the panel can *ask*, as opposed to everything it can change. */
  private readonly inspections: PanelInspections;

  constructor(
    extensionUri: vscode.Uri,
    scanner: Scanner,
    private readonly ctx: ProviderContext,
    private readonly onStateChanged: (result: ScanResult) => void,
  ) {
    this.mutator = new DependencyMutator(
      ctx,
      this.terminal,
      (label) => this.beginBusy(label),
      (message) => this.post({ type: 'error', message }),
    );

    /*
     * Messages are handled concurrently, deliberately.
     *
     * Serialising them through a queue would make a slow read — a license sweep
     * across a large workspace — block every click behind it, which is the
     * opposite of what the panel should feel like. What must not interleave is
     * handled a layer down instead, where the constraint actually is:
     * `TerminalRunner` runs package-manager commands through a `SerialQueue`
     * because one terminal cannot run two at once, `applyManifestEdit` refuses
     * an edit built against a document version that has moved, and bulk actions
     * arrive as a single message (see `bulkUpdate` in `core/protocol.ts`)
     * precisely so N packages cannot become N overlapping handlers.
     *
     * What remains is two *separate* user gestures landing together — which
     * takes clicking Update on two rows inside the same tick, and which the
     * webview's own busy state already disables.
     */
    this.inspections = new PanelInspections(
      ctx,
      scanner,
      (message) => this.post(message),
      () => this.latest,
      (depKey) => {
        this.selectedKey = depKey;
      },
    );

    this.host = new WebviewHost(extensionUri, (message) => {
      this.handleMessage(message).catch((error: unknown) => {
        this.post({ type: 'error', message: describeError(error) });
      });
    });

    // Closing the panel calls off the work that was running for it; nothing is
    // waiting for those answers any more.
    this.host.onDispose = () => {
      this.inspections.abortInFlight();
    };
  }

  get currentResult(): ScanResult {
    return this.latest;
  }

  /** Opens the panel, or reveals it if already open. */
  reveal(): void {
    this.host.reveal();
  }

  /** Pushes a new scan result to the webview and the tree view. */
  setResult(result: ScanResult): void {
    this.inspections.invalidateDetails();
    carryOverDetails(this.latest, result);
    this.latest = result;
    this.scanRevision++;
    this.post({
      type: 'state',
      groups: result.groups,
      summary: result.summary,
      manifests: result.manifests,
    });
    this.onStateChanged(result);
  }

  /**
   * Claims the busy state and returns the release for it. Callers pair the two
   * with a `finally` rather than remembering a matching "stop" call, and no
   * caller can clear a claim it does not hold.
   */
  beginBusy(label?: string): () => void {
    return this.host.beginBusy(label);
  }

  /** Opens the panel with the registry search UI focused. */
  revealSearch(): void {
    this.reveal();
    this.postOrQueue({ type: 'focusSearch' });
  }

  /**
   * Opens the panel with a specific package selected. Used by the tree view's
   * "Why Is This Installed?" action, and by the command palette when a row is
   * already selected.
   */
  revealDependency(depKey: string, section: 'details' | 'why'): void {
    this.reveal();
    this.postOrQueue({ type: 'focusDependency', depKey, reveal: section });
  }

  /** The row most recently opened in the drawer, for command-palette actions. */
  get lastSelectedKey(): string | undefined {
    return this.selectedKey;
  }

  private selectedKey: string | undefined;

  private post(message: HostMessage): void {
    this.host.post({ ...message, scanRevision: this.scanRevision });
  }

  /** Sends now if the webview can hear it, otherwise on its `ready`. */
  private postOrQueue(message: HostMessage): void {
    this.host.postOrQueue(message);
  }

  private async handleMessage(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case 'ready': {
        const pending = this.host.takePendingReveals();
        this.post({
          type: 'state',
          groups: this.latest.groups,
          summary: this.latest.summary,
          manifests: this.latest.manifests,
        });
        this.post({
          type: 'scanning',
          busy: this.host.busy,
          label: this.host.busyLabel,
        });
        // Anything asked for while the panel was still loading, replayed now
        // that there is something listening — and after `state`, so the row it
        // names already exists.
        for (const message of pending) {
          this.post(message);
        }
        return;
      }

      case 'refresh':
        await vscode.commands.executeCommand('orizzonte.refresh');
        return;

      case 'checkUpdates':
        await vscode.commands.executeCommand('orizzonte.checkUpdates');
        return;

      case 'exportReport':
        await vscode.commands.executeCommand('orizzonte.exportReport');
        return;

      case 'search':
        await this.inspections.handleSearch(
          message.query,
          message.ecosystem,
          message.requestId,
        );
        return;

      case 'cancelSearch':
        this.inspections.cancelSearch(message.requestId);
        return;

      case 'install':
        if (!this.isKnownManifest(message.manifestPath)) {
          this.post({ type: 'error', message: 'Unknown manifest.' });
          return;
        }
        await this.handleInstall(
          message.name,
          message.version,
          message.scope,
          message.manifestPath,
        );
        return;

      case 'update':
        await this.handleUpdate(message.depKey, message.toVersion);
        return;

      case 'updateAll':
        // Without a manifest the command owns the choice, because it owns the
        // quick-pick that makes it.
        if (message.manifestPath === undefined) {
          await vscode.commands.executeCommand('orizzonte.updateAll');
        } else {
          await this.updateAll(message.manifestPath);
        }
        return;

      case 'bulkUpdate':
        await this.handleBulkUpdate(message.targets);
        return;

      case 'bulkUninstall':
        await this.handleBulkUninstall(message.depKeys);
        return;

      case 'uninstall':
        await this.handleUninstall(message.depKey);
        return;

      case 'requestDetails':
        await this.inspections.handleDetails(message.depKey);
        return;

      case 'requestWhy':
        await this.inspections.handleWhy(message.depKey);
        return;

      case 'requestDuplicates':
        await this.inspections.handleDuplicates(message.requestId);
        return;

      case 'requestLicenses':
        await this.inspections.handleLicenses(message.requestId);
        return;

      case 'requestChangelog':
        await this.inspections.handleChangelog(message.depKey);
        return;

      case 'requestDependencyDiff':
        await this.inspections.handleDependencyDiff(message.requestId);
        return;

      case 'openExternal':
        await this.openExternal(message.url);
        return;

      case 'openManifest':
        if (!this.isKnownManifest(message.manifestPath)) {
          this.post({ type: 'error', message: 'Unknown manifest.' });
          return;
        }
        await this.openManifest(message.manifestPath, message.packageName);
        return;
    }
  }

  private async handleInstall(
    name: string,
    version: string | null,
    scope: DepScope,
    manifestPath: string,
  ): Promise<void> {
    const provider = providerForPath(manifestPath);
    if (!provider) {
      this.post({
        type: 'error',
        message: `No provider handles ${path.basename(manifestPath)}`,
      });
      return;
    }

    if (!provider.isValidPackageName(name)) {
      this.post({
        type: 'error',
        message: `"${name}" is not a valid package name.`,
      });
      return;
    }

    // A version is no more trusted than a name: both arrive from the webview,
    // and both end up on a command line.
    if (version !== null && !validateVersion(provider, version)) {
      this.post({
        type: 'error',
        message: `"${version}" is not a valid version.`,
      });
      return;
    }

    const verifyRegistry = async () => {
      if (
        !(await canUseInstallRegistry(
          provider,
          this.ctx,
          manifestPath,
          name,
          version,
          this.inspections.searchResultRegistry(provider.id, name, version),
          this.inspections.canInstallSearchResult(provider.id, name, version),
        ))
      ) {
        throw new Error(
          'The package manager registry cannot be verified against the search registry. Install through your package manager.',
        );
      }
    };

    const applied = await this.mutator.install(
      provider,
      manifestPath,
      name,
      version,
      scope,
      undefined,
      verifyRegistry,
    );

    if (applied === 'unsupported') {
      this.post({
        type: 'error',
        message:
          `Orizzonte cannot add ${name} to ${path.basename(manifestPath)} automatically. ` +
          `Opening the file so you can add it by hand.`,
      });
      await this.openManifest(manifestPath);
    }
    await this.refresh();
  }

  private async handleUpdate(depKey: string, toVersion: string): Promise<void> {
    const found = this.findDependency(depKey);
    if (!found) return;
    const { dep } = found;

    if (!validateVersion(providerFor(dep.ecosystem), toVersion)) {
      this.post({
        type: 'error',
        message: `"${toVersion}" is not a valid version.`,
      });
      return;
    }

    // Bulk updates already ask before crossing a major boundary; a single one
    // is no less likely to break the build, so it asks too.
    if (dep.updateKind === 'major') {
      const choice = await vscode.window.showWarningMessage(
        `Update ${dep.name} to ${toVersion}?`,
        {
          modal: true,
          detail: `This is a major upgrade from ${dep.installed ?? dep.declared} and may contain breaking changes.`,
        },
        'Update',
      );
      if (choice !== 'Update') return;
    }

    const applied = await this.mutator.update(
      dep,
      providerFor(dep.ecosystem),
      toVersion,
    );

    if (applied === 'unsupported') {
      this.post({
        type: 'error',
        message:
          `${dep.name} is declared in a form Orizzonte cannot rewrite safely ` +
          `(a computed or inherited version). Opening the file instead.`,
      });
      await this.openManifest(dep.manifestPath, dep.name);
    }
    await this.refresh();
  }

  /**
   * Every selected package, confirmed once and run in order.
   *
   * Sequential rather than parallel for the same reason `updateAll` is: these
   * are package-manager writes against a shared lockfile, run through a single
   * terminal.
   */
  private async handleBulkUpdate(
    targets: Array<{ depKey: string; toVersion: string }>,
  ): Promise<void> {
    // Rows the table no longer holds, and versions that do not pass their
    // provider's grammar, are dropped before anything is confirmed or run —
    // both arrive from the webview and neither is more trusted here than in
    // the single-package path.
    const resolved = resolveBulkUpdateTargets(this.latest, targets, (dep, v) =>
      validateVersion(providerFor(dep.ecosystem), v),
    );

    if (resolved.length === 0) return;

    const majors = resolved.filter((entry) => entry.dep.updateKind === 'major');
    const detail = majorUpgradeDetail(resolved.length, majors.length);

    const choice = await vscode.window.showWarningMessage(
      `Update ${resolved.length} selected package(s)?`,
      { modal: true, detail },
      'Update',
    );
    if (choice !== 'Update') return;

    await this.runUpdates(resolved);
    await this.refresh();
  }

  /**
   * Updates each entry in turn and reports, by name, the ones that did not.
   *
   * Two different outcomes, reported differently: a package declared in a
   * form Orizzonte will not rewrite (the user edits it by hand), and one whose
   * update threw (something went wrong, and the message says what). Both used
   * to be reported as the first.
   */
  private async runUpdates(
    entries: Array<{ dep: Dependency; toVersion: string }>,
  ): Promise<void> {
    const toolchains: ToolchainCache = new Map();
    await this.runBatch(
      entries,
      (entry) => entry.dep.name,
      (entry) =>
        this.mutator.update(
          entry.dep,
          providerFor(entry.dep.ecosystem),
          entry.toVersion,
          toolchains,
        ),
      'Update',
    );
  }

  private async runBatch<T>(
    items: readonly T[],
    name: (item: T) => string,
    run: (item: T) => Promise<MutationResult>,
    action: string,
  ): Promise<void> {
    const results = await runMutationBatch(items, run);
    const applied = results.filter(
      (entry) => entry.outcome === 'applied',
    ).length;
    const issues = results.filter((entry) => entry.outcome !== 'applied');
    const labels = {
      unsupported: 'manual edit required',
      failed: 'failed',
      pending: 'completion unverified',
      notAttempted: 'not attempted',
    };
    const details = issues.map(
      (entry) =>
        `${name(entry.item)}: ${labels[entry.outcome as keyof typeof labels]}${entry.error ? ` (${describeError(entry.error)})` : ''}`,
    );
    this.post({
      type: issues.length ? 'error' : 'notice',
      message: `${action}: ${applied} completed out of ${results.length}.${details.length ? ` ${details.join('; ')}.` : ''}`,
    });
  }

  private async handleBulkUninstall(depKeys: string[]): Promise<void> {
    const deps = resolveBulkUninstallTargets(this.latest, depKeys);

    if (deps.length === 0) return;

    const choice = await vscode.window.showWarningMessage(
      `Remove ${deps.length} selected package(s)?`,
      {
        modal: true,
        detail: deps.map((dep) => dep.name).join(', '),
      },
      'Remove',
    );
    if (choice !== 'Remove') return;

    const toolchains: ToolchainCache = new Map();
    await this.runBatch(
      deps,
      (dep) => dep.name,
      (dep) =>
        this.mutator.uninstall(dep, providerFor(dep.ecosystem), toolchains),
      'Remove',
    );
    await this.refresh();
  }

  /**
   * Updates one project. Also invoked from the `orizzonte.updateAll` command,
   * not just the webview.
   *
   * What is promised depends on what will run. Most ecosystems' own command
   * stays within the declared ranges, so the dialog counts only the packages
   * that can move inside them and says the rest need a range change. One that
   * goes to the latest releases counts everything. An ecosystem with no such
   * command (Gradle) is updated package by package to the latest release.
   */
  async updateAll(manifestPath: string): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      this.post({
        type: 'error',
        message: 'Trust this workspace before changing dependencies.',
      });
      return;
    }
    const group = this.latest.groups.find(
      (candidate) => candidate.manifestPath === manifestPath,
    );
    if (!group) return;

    const outdated = group.dependencies.filter(hasUpdate);
    if (outdated.length === 0) {
      this.post({
        type: 'notice',
        message: 'Everything is already up to date.',
      });
      return;
    }

    const provider = providerFor(group.ecosystem);
    const command = await this.mutator.bulkUpdateCommand(
      provider,
      manifestPath,
    );

    if (command?.reach === 'ranges') {
      const movable = outdated.filter(movesWithinRange);
      const beyond = outdated.length - movable.length;
      const beyondNote =
        beyond > 0
          ? ` ${beyond} newer release(s) outside the declared ranges, majors included, are not part of this — select those rows and use Update Selected.`
          : '';

      if (movable.length === 0) {
        this.post({
          type: 'notice',
          message: `Everything in ${group.label} is already at the newest version its declared range allows.${beyondNote}`,
        });
        return;
      }

      const choice = await vscode.window.showWarningMessage(
        `Update ${group.label} within its declared ranges?`,
        {
          modal: true,
          detail: `${movable.length} package(s) can move within their declared ranges.${beyondNote}`,
        },
        'Update',
      );
      if (choice !== 'Update') return;

      await this.mutator.runBulkUpdate(command, manifestPath);
      await this.refresh();
      return;
    }

    if (command) {
      const majors = outdated.filter((dep) => dep.updateKind === 'major');
      const choice = await vscode.window.showWarningMessage(
        `Update all dependencies in ${group.label} to their latest releases?`,
        {
          modal: true,
          detail: majorUpgradeDetail(outdated.length, majors.length),
        },
        'Update',
      );
      if (choice !== 'Update') return;

      await this.mutator.runBulkUpdate(command, manifestPath);
      await this.refresh();
      return;
    }

    // No bulk command: one update per package, to its latest release.
    const entries = outdated
      .filter((dep) => isUpdatable(dep) && dep.latest !== undefined)
      .map((dep) => ({ dep, toVersion: dep.latest as string }));
    if (entries.length === 0) {
      this.post({
        type: 'notice',
        message: `The outdated packages in ${group.label} are declared in forms Orizzonte cannot rewrite. Edit the manifest by hand.`,
      });
      return;
    }
    const majors = entries.filter((entry) => entry.dep.updateKind === 'major');
    const choice = await vscode.window.showWarningMessage(
      `Update all dependencies in ${group.label} to their latest releases?`,
      {
        modal: true,
        detail: majorUpgradeDetail(entries.length, majors.length),
      },
      'Update',
    );
    if (choice !== 'Update') return;

    await this.runUpdates(entries);
    await this.refresh();
  }

  private async handleUninstall(depKey: string): Promise<void> {
    const found = this.findDependency(depKey);
    if (!found) return;
    const { dep } = found;

    const choice = await vscode.window.showWarningMessage(
      `Remove ${dep.name} from ${path.basename(dep.manifestPath)}?`,
      { modal: true },
      'Remove',
    );
    if (choice !== 'Remove') return;

    const applied = await this.mutator.uninstall(
      dep,
      providerFor(dep.ecosystem),
    );

    if (applied === 'unsupported') {
      this.post({
        type: 'error',
        message: `Orizzonte could not remove ${dep.name} automatically. Opening the manifest.`,
      });
      await this.openManifest(dep.manifestPath, dep.name);
    }
    await this.refresh();
  }

  /**
   * Rescans the workspace.
   *
   * The watcher usually fires first; going through the command makes the
   * refresh deterministic even on filesystems where watch events are
   * unreliable.
   */
  private async refresh(): Promise<void> {
    await vscode.commands.executeCommand('orizzonte.refresh');
  }

  private findDependency(
    depKey: string,
  ): { group: ProjectGroup; dep: Dependency } | undefined {
    return findDependency(this.latest, depKey);
  }

  /**
   * True if `manifestPath` belongs to a manifest the last scan actually
   * found. Messages from the webview name a manifest by path rather than by
   * an opaque key (unlike dependencies, which resolve through
   * `findDependency`), so this is the one place that trust boundary is
   * enforced before the path is used as a command's cwd or opened as a file.
   */
  private isKnownManifest(manifestPath: string): boolean {
    return isKnownManifest(this.latest, manifestPath);
  }

  /** Only ever opens http(s) links, so a malformed registry field is inert. */
  private async openExternal(url: string): Promise<void> {
    await openExternalUrl(url);
  }

  private async openManifest(
    manifestPath: string,
    packageName?: string,
  ): Promise<void> {
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.file(manifestPath),
    );
    const editor = await vscode.window.showTextDocument(document, {
      preview: false,
    });

    if (!packageName) return;

    const index = findDeclaration(document.getText(), packageName);
    if (index >= 0) {
      const position = document.positionAt(index);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(
        new vscode.Range(position, position),
        vscode.TextEditorRevealType.InCenter,
      );
    }
  }

  dispose(): void {
    // The same reasoning the panel's own teardown applies: these outlive the
    // panel otherwise, and the license check fans out one registry request per
    // unique package in the workspace.
    this.inspections.dispose();
    this.terminal.dispose();
    this.host.dispose();
  }
}

/**
 * Copies the details the drawer fetched onto the same rows in a new result.
 *
 * A scan rebuilds every row from the manifests, and the registry details —
 * description, license, repository — are fetched on demand, one package at a
 * time, when a row is opened. Without this each rescan (every file-watcher
 * event, every install) dropped them, and the open drawer went blank.
 *
 * Only those details carry over. What the version lookup reports —
 * deprecation, size — comes from the new scan, so a package that stopped
 * being deprecated does not stay flagged.
 */
function carryOverDetails(previous: ScanResult, next: ScanResult): void {
  const details = new Map<string, Dependency>();
  for (const group of previous.groups) {
    for (const dep of group.dependencies) {
      if (dep.meta) details.set(dep.key, dep);
    }
  }
  if (details.size === 0) return;

  for (const group of next.groups) {
    for (const dep of group.dependencies) {
      const old = details.get(dep.key);
      if (
        !old?.meta ||
        old.source !== dep.source ||
        old.registryName !== dep.registryName
      )
        continue;
      const {
        deprecated: _deprecated,
        sizeBytes: _sizeBytes,
        ...kept
      } = old.meta;
      dep.meta = { ...kept, ...dep.meta };
    }
  }
}

/**
 * Whether the package's own declared range admits a newer release than the
 * one installed — what a within-ranges bulk update can actually deliver.
 */
function movesWithinRange(dep: Dependency): boolean {
  return (
    dep.wanted !== undefined &&
    dep.installed !== undefined &&
    compareVersions(dep.ecosystem, dep.wanted, dep.installed) > 0
  );
}

/** The confirmation dialog detail shared by bulk-update and update-all. */
function majorUpgradeDetail(count: number, majorCount: number): string {
  return majorCount > 0
    ? `${count} package(s), including ${majorCount} major upgrade(s) that may contain breaking changes.`
    : `${count} package(s), with no major upgrades detected.`;
}
