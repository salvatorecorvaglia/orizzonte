import * as path from 'node:path';
import type {
  EcosystemProvider,
  ProviderContext,
} from '../providers/provider.js';
import {
  goPrivatePatterns,
  matchesGoPrivate,
  npmScopeOf,
} from './privateRegistries.js';
import { protectUncertainSources } from './sourcePrivacy.js';
import type { Dependency } from './types.js';

export async function canUseInstallRegistry(
  provider: EcosystemProvider,
  ctx: ProviderContext,
  manifestPath: string,
  name: string,
  version: string | null,
  searchRegistry: string | undefined,
  defaultSearchSource: boolean,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (provider.id !== 'node') {
    if (!defaultSearchSource) return false;
    const text = await ctx.readFile(manifestPath);
    if (text === null) return false;
    if (provider.id === 'golang')
      return (
        !environment.GOPROXY &&
        !matchesGoPrivate(name, goPrivatePatterns(environment))
      );
    if (provider.id === 'composer')
      return (
        !environment.COMPOSER_REPO_PACKAGIST &&
        !Object.hasOwn(JSON.parse(text), 'repositories')
      );
    if (provider.id === 'cargo')
      return !Object.keys(environment).some((key) =>
        /^CARGO_(?:REGISTRIES|SOURCE|REGISTRY)_/.test(key),
      );
    const probe: Dependency = {
      key: name,
      name,
      ecosystem: provider.id,
      scope: 'prod',
      declared: version ?? '',
      updateKind: 'unknown',
      vulnerabilities: [],
      manifestPath,
      projectLabel: '',
    };
    await protectUncertainSources(
      {
        path: manifestPath,
        ecosystem: provider.id,
        name: '',
        dependencies: [probe],
      },
      text,
      ctx,
    );
    return probe.source !== 'private';
  }

  const nodeRegistryUncertain =
    Object.keys(environment).some((key) =>
      /^(?:npm_config_registry|yarn_npm_registry_server|npm_config_userconfig|npm_config_globalconfig)$/i.test(
        key,
      ),
    ) ||
    (
      await provider.parse(
        manifestPath,
        JSON.stringify({ dependencies: { [name]: version ?? '*' } }),
        ctx,
      )
    ).dependencies.some((dep) => dep.source === 'private');
  let matchingScopedRegistry = false;
  const npmScope = npmScopeOf(name);
  if (
    searchRegistry &&
    npmScope &&
    !Object.keys(environment).some((key) =>
      /^(?:npm_config_|yarn_npm_)/i.test(key),
    )
  ) {
    const toolchain = await provider.detectToolchain(manifestPath, ctx);
    const rc = await ctx.readFile(path.join(toolchain.cwd, '.npmrc'));
    const mappings =
      rc?.split(/\r?\n/).flatMap((line) => {
        const [key, ...value] = line.split('=');
        return key?.trim() === `${npmScope}:registry`
          ? [value.join('=').trim().replace(/\/+$/, '')]
          : [];
      }) ?? [];
    matchingScopedRegistry =
      toolchain.id === 'npm' &&
      !toolchain.isWorkspaceMember &&
      mappings.length === 1 &&
      mappings[0] === searchRegistry;
  }
  return (
    matchingScopedRegistry || (!nodeRegistryUncertain && defaultSearchSource)
  );
}
