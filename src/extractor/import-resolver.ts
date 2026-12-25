import fs from 'node:fs';
import path from 'node:path';
import type ts from 'typescript';
import type { ExtractionCache } from './extraction-cache';
import { loadTypeScript } from './lazy-typescript';

/** Extensions tried, in order, for a specifier without one. */
const RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mts', '.mjs'];
const INDEX_FILES = ['index.tsx', 'index.ts', 'index.jsx', 'index.js'];
const SCRIPT_EXTENSIONS = new Set([...RESOLVE_EXTENSIONS, '.cts', '.cjs']);

/** TypeScript sources that a JavaScript extension in an import can stand for. */
const TYPESCRIPT_SOURCES: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

const TSCONFIG_FILES = ['tsconfig.app.json', 'tsconfig.json'];

/** A file the alias config was read from, with what it looked like then. */
interface ConfigFileState {
  path: string;
  /** Null when the file didn't exist. */
  mtime: number | null;
  size: number | null;
}

/**
 * `compilerOptions.paths` of a project, with the files that decided it so a
 * later run can tell whether they changed without parsing them again.
 */
export interface AliasConfig {
  rootDir: string;
  /** Directory the targets in `paths` are relative to. */
  base?: string;
  paths?: Record<string, string[]>;
  files: ConfigFileState[];
}

/** An entry of Vite's `resolve.alias`, after Vite has normalized the option. */
export interface ImportAlias {
  find: string | RegExp;
  replacement: string;
}

/** Where to look for imports that aren't relative. Without it, they're skipped. */
export interface ImportResolverProject {
  rootDir: string;
  /** Aliases from the Vite config. They win over the ones in tsconfig. */
  aliases?: readonly ImportAlias[];
  /** Keeps the aliases read from tsconfig between runs. */
  cache?: ExtractionCache;
}

/** Resolves imports to source files. Remembers every answer; use one per walk. */
export interface ImportResolver {
  /** Absolute path of the script a specifier refers to, if it's in the project. */
  resolve(specifier: string, fromFile: string): string | undefined;
  /** Stats of a file, or undefined when it doesn't exist or isn't a file. */
  stat(filePath: string): fs.Stats | undefined;
}

function statFile(filePath: string): fs.Stats | undefined {
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

function* candidatesFor(base: string): Generator<string> {
  const extension = path.extname(base);
  if (SCRIPT_EXTENSIONS.has(extension)) yield base;
  for (const suffix of RESOLVE_EXTENSIONS) yield base + suffix;
  const stem = base.slice(0, base.length - extension.length);
  for (const source of TYPESCRIPT_SOURCES[extension] ?? []) yield stem + source;
  for (const index of INDEX_FILES) yield path.join(base, index);
}

function configFileState(filePath: string): ConfigFileState {
  const stat = statFile(filePath);
  return { path: filePath, mtime: stat?.mtimeMs ?? null, size: stat?.size ?? null };
}

function isUnchanged(config: AliasConfig): boolean {
  return config.files.every((file) => {
    const now = configFileState(file.path);
    return now.mtime === file.mtime && now.size === file.size;
  });
}

/** Reads `paths` from the first tsconfig that has any, following `extends`. */
function readAliasConfig(rootDir: string): AliasConfig {
  const files: ConfigFileState[] = [];

  for (const fileName of TSCONFIG_FILES) {
    const fullPath = path.join(rootDir, fileName);
    if (!statFile(fullPath)) {
      files.push(configFileState(fullPath));
      continue;
    }

    try {
      const ts = loadTypeScript();
      const readFile = (file: string) => {
        files.push(configFileState(file));
        return ts.sys.readFile(file);
      };
      const { config, error } = ts.readConfigFile(fullPath, readFile);
      if (error) continue;

      // Only the options matter, so don't let TypeScript list the project.
      const host: ts.ParseConfigHost = {
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        fileExists: ts.sys.fileExists,
        readFile,
        readDirectory: () => [],
      };
      const { options } = ts.parseJsonConfigFileContent(config, host, rootDir, undefined, fullPath);
      if (!options.paths) continue;

      // Without `baseUrl`, targets are relative to the config that lists them.
      const base = options.baseUrl
        ?? (typeof options.pathsBasePath === 'string' ? options.pathsBasePath : rootDir);
      return { rootDir, base, paths: options.paths, files };
    } catch {
      // Ignore malformed tsconfig and continue with default resolution.
    }
  }

  return { rootDir, files };
}

/** The project's aliases, from the cache when no tsconfig changed since. */
function loadAliasConfig(rootDir: string, cache?: ExtractionCache): AliasConfig {
  const cached = cache?.getAliasConfig();
  if (cached && cached.rootDir === rootDir && isUnchanged(cached)) return cached;
  const config = readAliasConfig(rootDir);
  cache?.setAliasConfig(config);
  return config;
}

/** Paths an aliased specifier can refer to, in the order tsconfig lists them. */
function* aliasTargets(specifier: string, { base, paths }: AliasConfig): Generator<string> {
  if (!base || !paths) return;

  for (const [pattern, targets] of Object.entries(paths)) {
    const wildcard = pattern.indexOf('*');
    let matched = '';

    if (wildcard === -1) {
      if (specifier !== pattern) continue;
    } else {
      const prefix = pattern.slice(0, wildcard);
      const suffix = pattern.slice(wildcard + 1);
      if (
        specifier.length < prefix.length + suffix.length
        || !specifier.startsWith(prefix)
        || !specifier.endsWith(suffix)
      ) continue;
      matched = specifier.slice(prefix.length, specifier.length - suffix.length);
    }

    for (const target of targets) {
      yield path.resolve(base, target.replace('*', () => matched));
    }
  }
}

/** Applies the first alias that matches, by the rules Vite uses. */
function applyViteAlias(specifier: string, aliases: readonly ImportAlias[]): string | undefined {
  const alias = aliases.find(({ find }) => (typeof find === 'string'
    ? specifier === find || specifier.startsWith(find.endsWith('/') ? find : `${find}/`)
    : specifier.search(find) !== -1));
  return alias && specifier.replace(alias.find, alias.replacement);
}

/** Paths Vite looks at for an absolute import: `/src/x` starts at the project root. */
function absoluteTargets(specifier: string, rootDir: string): string[] {
  if (!path.isAbsolute(specifier)) return [];
  const absolute = path.normalize(specifier);
  if (absolute.startsWith(rootDir + path.sep)) return [absolute];
  return specifier.startsWith('/') ? [path.join(rootDir, specifier), absolute] : [absolute];
}

/**
 * This package's own entries. The plugin aliases one to the file it generates,
 * and a monorepo may alias the rest to their source. Neither has app keys.
 */
function isOwnEntry(specifier: string): boolean {
  return specifier === 'vite-bundled-i18n' || specifier.startsWith('vite-bundled-i18n/');
}

function isInPackage(filePath: string, rootDir: string): boolean {
  return path.relative(rootDir, filePath).split(path.sep).includes('node_modules');
}

/**
 * Creates a resolver for relative imports and, when `project` is given, for
 * paths from the project root and the aliases in its Vite config and tsconfig.
 */
export function createImportResolver(project?: ImportResolverProject): ImportResolver {
  const stats = new Map<string, fs.Stats | undefined>();
  const resolved = new Map<string, string | undefined>();
  const rootDir = project && path.resolve(project.rootDir);
  let tsconfigAliases: AliasConfig | undefined;

  function stat(filePath: string): fs.Stats | undefined {
    if (stats.has(filePath)) return stats.get(filePath);
    const result = statFile(filePath);
    stats.set(filePath, result);
    return result;
  }

  function resolveBase(base: string): string | undefined {
    if (resolved.has(base)) return resolved.get(base);
    let result: string | undefined;
    for (const candidate of candidatesFor(base)) {
      if (stat(candidate)) {
        result = candidate;
        break;
      }
    }
    resolved.set(base, result);
    return result;
  }

  function resolveRelative(specifier: string, fromFile: string): string | undefined {
    return resolveBase(path.resolve(path.dirname(fromFile), specifier));
  }

  function resolveFirst(targets: Iterable<string>): string | undefined {
    for (const target of targets) {
      const match = resolveBase(target);
      if (match) return match;
    }
    return undefined;
  }

  return {
    stat,
    resolve(specifier, fromFile) {
      if (!project || !rootDir) {
        return specifier.startsWith('.') ? resolveRelative(specifier, fromFile) : undefined;
      }

      if (isOwnEntry(specifier)) return undefined;

      const target = applyViteAlias(specifier, project.aliases ?? []) ?? specifier;
      const file = target.startsWith('.')
        ? resolveRelative(target, fromFile)
        : resolveFirst(absoluteTargets(target, rootDir));
      if (file) return path.isAbsolute(target) && isInPackage(file, rootDir) ? undefined : file;
      if (specifier.startsWith('.')) return undefined;

      tsconfigAliases ??= loadAliasConfig(rootDir, project.cache);
      return resolveFirst(aliasTargets(specifier, tsconfigAliases));
    },
  };
}
