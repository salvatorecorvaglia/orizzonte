/**
 * The per-package detail panel: metadata, advisories, and the reverse
 * dependency tree that answers "why is this here?".
 */

import { useEffect, useRef } from 'react';
import type { ChangelogEntry, Dependency, DepNode } from '../core/types.js';
import {
  currentVersion,
  declaredLabel,
  hasUpdate,
  isUpdatable,
  notUpdatableReason,
  scopeLabel,
  sourceLabel,
} from '../core/vocabulary.js';
import { ECOSYSTEM_LABELS, formatBytes, formatDate } from './format.js';
import { Icon } from './Icon.js';
import { useDismissableOverlay } from './useDismissableOverlay.js';
import { post } from './vscodeApi.js';

interface Props {
  dep: Dependency;
  why:
    | { roots: DepNode[]; source: 'lockfile' | 'registry'; partial?: boolean }
    | undefined;
  /**
   * Undefined and `changelogLoaded: false` means "not answered yet";
   * undefined with `changelogLoaded: true` means the host looked and found
   * nothing to show (not a GitHub repository) — the two read differently
   * because only the second means there is nothing left to wait for.
   */
  changelogEntries: ChangelogEntry[] | undefined;
  changelogLoaded: boolean;
  /** Why the release notes could not be fetched, when they could not. */
  changelogError?: string;
  /** Which section the command that opened this drawer wants to land on. */
  reveal: 'details' | 'why';
  /**
   * True while a scan or a write is in flight.
   *
   * The drawer offers the same writes the row does, so it takes the same busy
   * rule — otherwise a scan blocked Update in the table and left the identical
   * button live one panel to the right. Links, metadata and the Why tree are
   * reads and stay available.
   */
  busy?: boolean;
  /**
   * Changes whenever new scan data arrives. A rescan drops the "why" tree and
   * the release notes this drawer asked for, so it asks again.
   */
  scanGeneration?: number;
  onClose: () => void;
  /** `toVersion` defaults to `latest` when the caller does not name one. */
  onUpdate: (dep: Dependency, toVersion?: string) => void;
  onUninstall: (dep: Dependency) => void;
}

export function DetailDrawer({
  dep,
  why,
  changelogEntries,
  changelogLoaded,
  changelogError,
  reveal,
  busy = false,
  scanGeneration = 0,
  onClose,
  onUpdate,
  onUninstall,
}: Props) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const whyRef = useRef<HTMLElement>(null);
  const handleKeyDown = useDismissableOverlay(onClose);

  // Metadata and the dependency tree are fetched lazily — pulling them for
  // every row up front would mean thousands of needless registry calls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scanGeneration is a re-request trigger, not a value read here
  useEffect(() => {
    post({ type: 'requestDetails', depKey: dep.key });
    post({ type: 'requestWhy', depKey: dep.key });
  }, [dep.key, scanGeneration]);

  /*
   * "Why Is This Installed?" opens this drawer specifically to answer that
   * question, but the Why tree is the last section — without this the user
   * lands at the top and has to go looking for what they asked for.
   *
   * `dep.key` is in the dependency list so that asking "why" about a second
   * package reveals the section again rather than leaving the drawer wherever
   * the previous package left it.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useEffect(() => {
    if (reveal === 'why') {
      // Focused as well as scrolled to. `useDismissableOverlay` listens on the
      // drawer's own element, so a drawer nothing has focused cannot hear the
      // Escape that closes it — which is what opening straight to the Why
      // section used to do.
      whyRef.current?.scrollIntoView({ block: 'start' });
      whyRef.current?.focus();
    } else {
      headingRef.current?.focus();
    }
  }, [reveal, dep.key]);

  const openLink = (url: string) => post({ type: 'openExternal', url });
  const { homepage, repository, changelogUrl } = dep.meta ?? {};

  return (
    <aside
      className="drawer"
      aria-label={`Details for ${dep.name}`}
      onKeyDown={handleKeyDown}
    >
      <div className="drawer__title">
        {/* Focusable so opening the drawer moves the caret somewhere sensible. */}
        <h2 ref={headingRef} tabIndex={-1}>
          {dep.name}
        </h2>
        <button
          type="button"
          className="ghost"
          onClick={onClose}
          aria-label="Close details"
        >
          <Icon name="close" />
        </button>
      </div>

      <div className="muted drawer__subtitle">
        {ECOSYSTEM_LABELS[dep.ecosystem]} · {dep.projectLabel}
      </div>

      {dep.meta?.deprecated && (
        <div className="callout callout--warn">
          <strong>Deprecated.</strong> {dep.meta.deprecated}
        </div>
      )}

      {dep.lookupFailed && (
        <div className="callout callout--info">
          Could not reach the registry for this package, so version information
          may be missing or out of date.
        </div>
      )}

      {dep.meta?.description && (
        <p className="drawer__desc">{dep.meta.description}</p>
      )}

      <section>
        <h3>Versions</h3>
        <dl>
          <dt>Declared</dt>
          <dd>
            <code>{declaredLabel(dep)}</code>
          </dd>
          {dep.cargoTarget !== undefined && (
            <>
              <dt>Target</dt>
              <dd>
                <code>{dep.cargoTarget}</code>
              </dd>
            </>
          )}
          <dt>Scope</dt>
          <dd>{scopeLabel(dep, 'long')}</dd>
          {sourceLabel(dep) && (
            <>
              <dt>Source</dt>
              <dd>{sourceLabel(dep)}</dd>
            </>
          )}
          {dep.registryName && dep.registryName !== dep.name && (
            <>
              <dt>Registry package</dt>
              <dd>
                <code>{dep.registryName}</code>
              </dd>
            </>
          )}
          <dt>Installed</dt>
          <dd>
            <code>{currentVersion(dep)}</code>
            {(dep.installedIsApproximate ||
              (dep.versionResolution &&
                dep.versionResolution.confidence !== 'exact')) && (
              <span className="muted">
                {' '}
                — unverified; excluded from vulnerability checks
              </span>
            )}
          </dd>
          {dep.versionResolution && (
            <>
              <dt>Version evidence</dt>
              <dd>
                {
                  {
                    'lockfile-importer':
                      'Lockfile entry for this workspace member',
                    'lockfile-descriptor':
                      'Lockfile entry matching this declaration',
                    'lockfile-single':
                      'Single matching package in the lockfile',
                    'lockfile-range':
                      'Inferred from matching lockfile versions',
                    declaration: 'Exact version declared in the manifest',
                    constraint: 'Estimated from the declared version range',
                    unresolved: 'No matching version could be resolved',
                  }[dep.versionResolution.source]
                }
              </dd>
            </>
          )}
          {dep.wanted && dep.wanted !== dep.installed && (
            <>
              <dt title="Highest version allowed by the declared range">
                Wanted
              </dt>
              <dd>
                <code>{dep.wanted}</code>
              </dd>
            </>
          )}
          <dt>Latest</dt>
          <dd>
            <code>{dep.latest ?? '—'}</code>
          </dd>
        </dl>

        {/*
         * Two upgrades are worth offering, because they answer different
         * questions. `wanted` is the highest version the declared range already
         * allows — it needs no manifest change and cannot break the build by
         * definition — while `latest` may cross a major boundary. Showing only
         * the second meant the safe upgrade was computed, displayed, and then
         * left to be applied by hand.
         */}
        {!(dep.mutationCapabilities?.update !== false && isUpdatable(dep)) && (
          <div className="muted">{notUpdatableReason(dep)}</div>
        )}
        <div className="drawer__actions">
          {dep.mutationCapabilities?.update !== false &&
            isUpdatable(dep) &&
            dep.wanted &&
            dep.wanted !== dep.installed &&
            dep.wanted !== dep.latest && (
              <button
                type="button"
                className="drawer__action secondary"
                disabled={busy}
                onClick={() => onUpdate(dep, dep.wanted)}
              >
                Update to {dep.wanted}
              </button>
            )}
          {dep.mutationCapabilities?.update !== false &&
            isUpdatable(dep) &&
            dep.latest &&
            dep.updateKind !== 'none' &&
            dep.updateKind !== 'unknown' && (
              <button
                type="button"
                className="drawer__action"
                disabled={busy}
                onClick={() => onUpdate(dep, dep.latest)}
              >
                Update to {dep.latest}
                {dep.updateKind === 'major' ? ' (major)' : ''}
              </button>
            )}
        </div>
      </section>

      {/*
       * Only offered alongside an actual update — a package already current
       * has no "between" to show — and only once a repository is known,
       * which `changelogLoaded` distinguishes from "checked, and it isn't
       * on GitHub" (the section stays hidden for the latter).
       */}
      {hasUpdate(dep) &&
        dep.meta?.repository &&
        (!changelogLoaded || changelogEntries || changelogError) && (
          <section>
            <h3>What&rsquo;s changed</h3>
            {changelogError ? (
              <div className="muted">{changelogError}</div>
            ) : !changelogLoaded ? (
              <div className="muted">Loading…</div>
            ) : changelogEntries!.length === 0 ? (
              <div className="muted">
                No release notes found for this update.
              </div>
            ) : (
              <div className="changelog">
                {changelogEntries!.map((entry) => (
                  <div className="changelog__entry" key={entry.url}>
                    <div className="changelog__entry-header">
                      <button
                        type="button"
                        className="link"
                        onClick={() => openLink(entry.url)}
                      >
                        {entry.title ?? entry.version}
                      </button>
                      {entry.publishedAt && (
                        <span className="muted">
                          {formatDate(entry.publishedAt)}
                        </span>
                      )}
                    </div>
                    <div className="changelog__entry-body">
                      {entry.body || 'No description provided.'}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

      <section>
        <h3>Package</h3>
        <dl>
          <dt>Size</dt>
          <dd>{formatBytes(dep.meta?.sizeBytes)}</dd>
          {dep.meta?.license && (
            <>
              <dt>License</dt>
              <dd>{dep.meta.license}</dd>
            </>
          )}
          {dep.meta?.author && (
            <>
              <dt>Author</dt>
              <dd>{dep.meta.author}</dd>
            </>
          )}
        </dl>

        <div className="drawer__links">
          {homepage && (
            <button
              type="button"
              className="link"
              onClick={() => openLink(homepage)}
            >
              Homepage
            </button>
          )}
          {repository && (
            <button
              type="button"
              className="link"
              onClick={() => openLink(repository)}
            >
              Repository
            </button>
          )}
          {changelogUrl && (
            <button
              type="button"
              className="link"
              onClick={() => openLink(changelogUrl)}
            >
              Changelog
            </button>
          )}
          <button
            type="button"
            className="link"
            onClick={() =>
              post({
                type: 'openManifest',
                manifestPath: dep.manifestPath,
                packageName: dep.name,
              })
            }
          >
            Open manifest
          </button>
        </div>
      </section>

      {dep.vulnerabilities.length > 0 && (
        <section>
          <h3>Security ({dep.vulnerabilities.length})</h3>
          {/*
           * Ordered worst-first by `core/audit`, so the advisory that decides
           * what you do about this package is the one you read first.
           */}
          {dep.vulnerabilities.map((vuln) => (
            <div
              key={vuln.id}
              className={`callout callout--error severity-${vuln.severity}`}
            >
              <div>
                {/*
                 * A dot carrying the severity colour. Every advisory used the
                 * same red callout, so `critical` and `low` were told apart by
                 * one word of uppercase text and nothing else.
                 */}
                <span className="severity-dot" aria-hidden="true" />
                <strong>{vuln.severity.toUpperCase()}</strong>
                {/*
                 * Said out loud when the rating is ours rather than the
                 * advisory's — most often a CVSS v4.0 vector, which has no
                 * closed-form score. Presenting that as a plain "MODERATE"
                 * reads as a measured verdict on something nobody measured.
                 */}
                {vuln.severityUnknown && (
                  <span
                    className="muted"
                    title="This advisory reported no severity Orizzonte could read, so this is a conservative default rather than the advisory's own rating."
                  >
                    {' '}
                    (not reported)
                  </span>
                )}{' '}
                ·{' '}
                <button
                  type="button"
                  className="link"
                  onClick={() => openLink(vuln.url)}
                >
                  {vuln.id}
                </button>
              </div>
              <div className="callout__line">{vuln.summary}</div>
              {vuln.fixedVersion && (
                <div className="callout__line">
                  Fixed in <code>{vuln.fixedVersion}</code>
                </div>
              )}
              {vuln.aliases.length > 0 && (
                <div className="muted callout__aliases">
                  {vuln.aliases.join(', ')}
                </div>
              )}
            </div>
          ))}
        </section>
      )}

      {/*
       * The same actions the row offers, in the same words.
       *
       * The row has Update and Remove; the drawer had only Update, so
       * reading about a package and then deciding to remove it meant
       * closing the drawer and finding the row again — in a list the drawer may
       * have scrolled away from. These post the identical messages the row
       * does, including the host's confirmation prompt before an uninstall.
       *
       * Placed after Security and before the Why tree: you should have read any
       * advisory before you are offered Remove, and the tree can run long
       * enough to push these off the screen.
       */}
      <section>
        <h3>Manage</h3>
        <div className="drawer__actions">
          <button
            type="button"
            className="danger"
            title={`Remove ${dep.name} from this project`}
            disabled={busy || dep.mutationCapabilities?.remove === false}
            onClick={() => onUninstall(dep)}
          >
            Remove
          </button>
        </div>
      </section>

      <section ref={whyRef} tabIndex={-1}>
        <h3>
          {why?.source === 'registry'
            ? 'Package dependencies'
            : 'Why is this installed?'}
        </h3>
        {why === undefined ? (
          <div className="muted">Resolving…</div>
        ) : why.roots.length === 0 ? (
          <div className="muted">
            No dependency graph available. Install the project to generate a
            lockfile and this will fill in.
          </div>
        ) : (
          <>
            {/*
              The registry fallback is deps.dev's graph of what this package
              *depends on* — a different question from why it is here. With no
              lockfile the answer to that one is simply the manifest, so say
              that, and label the tree as what it is.
            */}
            <div className="muted drawer__why-source">
              {why.source === 'lockfile'
                ? 'From this project’s lockfile.'
                : `Declared directly in ${manifestFileName(dep.manifestPath)}. No usable local path was found. This is a registry package-dependency graph showing what ${dep.name} pulls in, from deps.dev.`}
            </div>
            {why.partial && (
              <p className="muted">
                Partial explanation: some resolutions or paths could not be
                identified uniquely.
              </p>
            )}
            <div className="tree">
              <NodeList nodes={why.roots} depth={0} />
            </div>
          </>
        )}
      </section>
    </aside>
  );
}

/** `packages/web/package.json` -> `package.json`, on either separator. */
function manifestFileName(manifestPath: string): string {
  return manifestPath.split(/[\\/]/).pop() ?? manifestPath;
}

function NodeList({ nodes, depth }: { nodes: DepNode[]; depth: number }) {
  // A hard stop keeps a pathological graph from locking up the renderer.
  if (depth > 8) {
    return (
      <ul>
        <li className="muted">…</li>
      </ul>
    );
  }

  return (
    <ul>
      {nodes.map((node) => (
        <li
          key={`${node.id ?? `${node.name}-${node.version ?? ''}`}-${node.requestedRange ?? ''}`}
        >
          {node.name}
          {node.version && <span className="muted"> {node.version}</span>}
          {node.requestedRange && (
            <span className="muted"> ({node.requestedRange})</span>
          )}
          {node.truncated && <span className="muted"> (partial)</span>}
          {node.children.length > 0 && (
            <NodeList nodes={node.children} depth={depth + 1} />
          )}
        </li>
      ))}
    </ul>
  );
}
