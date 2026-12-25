import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ImportAlias } from '../extractor/import-resolver';

const VITE_CONFIG_FILES = ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts'].map((extension) => `vite.config.${extension}`);

/** Set in the process that loads a Vite config, in case that config needs its aliases. */
const LOADING_FLAG = 'VITE_I18N_LOADING_CONFIG';

/**
 * Loads the config in the current directory and writes its aliases to file
 * descriptor 3, which leaves stdout and stderr to the config itself.
 *
 * It runs in a process of its own because Vite can only load a config
 * asynchronously, while `emitI18nBuildArtifacts` returns its result directly.
 * Timers, exits and environment changes of plugins stay in there too.
 */
const LOAD_SCRIPT = `
import { writeFileSync } from 'node:fs';
const [vite, root] = process.argv.slice(1);
let result;
try {
  const module = await import(vite);
  // Vite 5 and 6 resolve to a CommonJS wrapper, with everything on "default".
  const { resolveConfig } = module.resolveConfig ? module : module.default;
  const config = await resolveConfig({ root, logLevel: 'silent' }, 'build', 'production', 'production');
  result = {
    root: config.root,
    aliases: config.resolve.alias.map(({ find, replacement }) => ({
      find: typeof find === 'string' ? find : { source: find.source, flags: find.flags },
      replacement,
    })),
  };
} catch (error) {
  result = { error: error instanceof Error ? error.message : String(error) };
}
writeFileSync(3, JSON.stringify(result));
process.exit();
`;

interface LoadedConfig {
  root: string;
  aliases: { find: string | { source: string; flags: string }; replacement: string }[];
}

/** The Vite that runs the project's builds, or else one next to this package. */
function findVite(configDir: string): string {
  for (const from of [path.join(configDir, 'package.json'), import.meta.url]) {
    try {
      return pathToFileURL(createRequire(from).resolve('vite')).href;
    } catch {
      // Not installed there.
    }
  }
  throw new Error('Vite is not installed.');
}

/** Loads the config in `configDir`. `root` overrides the one it sets. */
function loadConfig(configDir: string, root?: string): LoadedConfig {
  const { output, error, status, signal } = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', LOAD_SCRIPT, findVite(configDir), ...(root ? [root] : [])],
    {
      cwd: configDir,
      env: { ...process.env, [LOADING_FLAG]: '1' },
      encoding: 'utf-8',
      stdio: ['ignore', 'inherit', 'inherit', 'pipe'],
    },
  );
  if (error) throw error;
  if (!output[3]) throw new Error(`Loading it ended with ${signal ?? `exit code ${status}`}.`);

  const result = JSON.parse(output[3]) as LoadedConfig | { error: string };
  if ('error' in result) throw new Error(result.error);
  return result;
}

function findConfigFile(dir: string): string | undefined {
  return VITE_CONFIG_FILES.map((file) => path.join(dir, file)).find((file) => fs.existsSync(file));
}

function isSameDirectory(a: string, b: string): boolean {
  return fs.realpathSync(a) === fs.realpathSync(b);
}

/**
 * The import aliases of the project's Vite config, for a build that doesn't
 * run inside Vite. It then finds the same components as `vite build`. The
 * config is loaded the way Vite does, because plugins can add aliases too
 * (Laravel's adds `@`, for example).
 *
 * The config is looked for in `rootDir`, and in the current directory if its
 * `root` option points to `rootDir`. Without one there are no aliases. If it
 * can't be loaded, that is reported and the ones in tsconfig remain.
 */
export function loadViteAliases(rootDir: string): readonly ImportAlias[] {
  if (process.env[LOADING_FLAG]) return [];

  const project = path.resolve(rootDir);
  const current = process.cwd();
  const ownConfig = findConfigFile(project);
  const configFile = ownConfig ?? (project.startsWith(current + path.sep) ? findConfigFile(current) : undefined);
  if (!configFile) return [];

  try {
    const config = loadConfig(path.dirname(configFile), ownConfig && project);
    if (!isSameDirectory(config.root, project)) return [];
    return config.aliases.map(({ find, replacement }) => ({
      find: typeof find === 'string' ? find : new RegExp(find.source, find.flags),
      replacement,
    }));
  } catch (error) {
    console.warn(
      `vite-bundled-i18n: could not load ${configFile}, so keys in components imported through its aliases may be missing.`
      + ` ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}
