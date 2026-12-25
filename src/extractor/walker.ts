import fs from 'node:fs';
import path from 'node:path';
import { globSync } from 'tinyglobby';
import * as extractModule from './extract';
import { createImportResolver, type ImportAlias, type ImportResolver } from './import-resolver';
import type { ExtractedKey } from './types';
import type { CacheFileEntry, ExtractionCache } from './extraction-cache';
import type {
  WalkerOptions,
  RouteAnalysis,
  ProjectAnalysis,
} from './walker-types';

/**
 * Resolves an import specifier to an absolute file path.
 *
 * Handles relative imports and, when `rootDir` is given, the aliases in the
 * project's tsconfig. Returns undefined for packages, for anything that isn't
 * a script, and when no file is found.
 */
export function resolveImport(
  specifier: string,
  fromFile: string,
  rootDir?: string,
): string | undefined {
  return createImportResolver(rootDir === undefined ? undefined : { rootDir }).resolve(specifier, fromFile);
}

/**
 * Derives a route identifier from the entry point file path.
 *
 * Strips the rootDir prefix and `src/pages/` prefix, then removes the extension.
 * Falls back to stripping just the rootDir prefix if `src/pages/` is not present.
 */
export function deriveRouteId(entryPoint: string, rootDir: string): string {
  let rel = path.relative(rootDir, entryPoint);

  const pagesPrefix = path.join('src', 'pages') + path.sep;
  if (rel.startsWith(pagesPrefix)) {
    rel = rel.slice(pagesPrefix.length);
  }

  // Strip extension
  const ext = path.extname(rel);
  if (ext) {
    rel = rel.slice(0, -ext.length);
  }

  return rel;
}

/**
 * Discovers namespace names from locale JSON files.
 *
 * Reads `{localesDir}/{defaultLocale}/` and returns sorted `.json`
 * filenames without their extension.
 */
export function discoverNamespaces(
  localesDir: string,
  defaultLocale: string,
): string[] {
  const dir = path.join(localesDir, defaultLocale);

  try {
    const entries = fs.readdirSync(dir);
    return entries
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5))
      .sort();
  } catch {
    return [];
  }
}

interface WalkRouteOptions {
  rootDir: string;
  extractionScope: 'global' | 'scoped';
  hookSources?: string[];
  /** Forwarded to `extractKeys`. Pre-v0.7 the build path silently dropped this. */
  keyFields?: string[];
  aliases?: readonly ImportAlias[];
  cache?: ExtractionCache;
}

/** What the walker needs from one source file, with its imports resolved. */
interface WalkedFile {
  path: string;
  keys: readonly ExtractedKey[];
  scopes: readonly string[];
  imports: readonly string[];
  dynamicImports: readonly string[];
}

/**
 * State shared by every route of one walk, so a component that many pages
 * use is read, parsed and resolved once.
 */
interface WalkSession {
  /** A source file, or undefined when it can't be read. */
  load(filePath: string): WalkedFile | undefined;
  /** Whether `file` pulls the target of one of its `import()` calls into its route. */
  followsDynamicImport(file: WalkedFile, target: string): boolean;
}

function createWalkSession(
  options: WalkRouteOptions,
  pageEntries: ReadonlySet<string> = new Set(),
): WalkSession {
  const resolver = createImportResolver(options);
  const files = new Map<string, WalkedFile | undefined>();

  function load(filePath: string): WalkedFile | undefined {
    if (files.has(filePath)) return files.get(filePath);
    const entry = readEntry(filePath, options, resolver);
    const resolveAll = (specifiers: readonly string[]) => specifiers
      .map((specifier) => resolver.resolve(specifier, filePath))
      .filter((target) => target !== undefined);
    const file = entry && {
      path: filePath,
      keys: entry.keys,
      scopes: entry.scopes,
      imports: resolveAll(entry.imports),
      dynamicImports: resolveAll(entry.dynamicImports),
    };
    files.set(filePath, file);
    return file;
  }

  return {
    load,
    // A router lazy-loads every page, and each page is a route of its own:
    // following those imports would put the whole app in every page that
    // imports the router. A page glob can also match plain components. When
    // a page lazy-loads one that has no scope, nothing else ships its keys.
    followsDynamicImport(file, target) {
      if (!pageEntries.has(target)) return true;
      return pageEntries.has(file.path) && load(target)?.scopes.length === 0;
    },
  };
}

/**
 * Extraction result of a single file as it is on disk, from `options.cache`
 * when its mtime and size match. Undefined when the file can't be read.
 */
export function extractFile(
  filePath: string,
  options: Omit<WalkRouteOptions, 'rootDir'>,
): CacheFileEntry | undefined {
  return readEntry(filePath, options, createImportResolver());
}

function readEntry(
  filePath: string,
  options: Omit<WalkRouteOptions, 'rootDir'>,
  resolver: ImportResolver,
): CacheFileEntry | undefined {
  const stat = resolver.stat(filePath);
  if (!stat) return undefined;

  const cached = options.cache?.get(filePath);
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached;

  let source: string;
  try {
    source = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return undefined;
  }

  const result = extractModule.extractKeys(source, {
    scope: options.extractionScope,
    filePath,
    hookSources: options.hookSources,
    keyFields: options.keyFields,
  });
  const entry: CacheFileEntry = {
    mtime: stat.mtimeMs,
    size: stat.size,
    imports: result.imports,
    dynamicImports: result.dynamicImports,
    keys: result.keys,
    scopes: result.scopes,
  };
  options.cache?.set(filePath, entry);
  return entry;
}

/**
 * Adds keys that aren't in `into` yet. A key some code requires stays
 * required, even if other code only looks it up as optional.
 */
function mergeKeys(into: Map<string, ExtractedKey>, keys: readonly ExtractedKey[]): void {
  for (const key of keys) {
    const known = into.get(key.key);
    if (!known || (known.optional && !key.optional)) into.set(key.key, key);
  }
}

/**
 * Walks a single route's import graph starting from the entry point.
 *
 * Reads each file, extracts translation keys and import specifiers,
 * then recursively follows the imports that resolve to project files. Handles
 * circular imports via a visited set and deduplicates keys by key string.
 */
export function walkRoute(
  entryPoint: string,
  options: WalkRouteOptions,
): RouteAnalysis {
  return walkRouteIn(createWalkSession(options), entryPoint, options.rootDir);
}

function walkRouteIn(session: WalkSession, entryPoint: string, rootDir: string): RouteAnalysis {
  const entryPath = path.resolve(entryPoint);
  const visited = new Set<string>();
  const keys = new Map<string, ExtractedKey>();
  const scopes = new Set<string>();
  const files: string[] = [];

  function visit(filePath: string): void {
    if (visited.has(filePath)) return;
    visited.add(filePath);

    const file = session.load(filePath);
    if (!file) return;

    files.push(filePath);
    mergeKeys(keys, file.keys);
    for (const scope of file.scopes) scopes.add(scope);
    for (const target of file.imports) visit(target);
    for (const target of file.dynamicImports) {
      if (session.followsDynamicImport(file, target)) visit(target);
    }
  }

  visit(entryPath);

  return {
    entryPoint: entryPath,
    routeId: deriveRouteId(entryPath, rootDir),
    scopes: [...scopes],
    entryScopes: [...(session.load(entryPath)?.scopes ?? [])],
    keys: [...keys.values()],
    files,
  };
}

/**
 * Walks the entire project: finds page entry points, analyzes each route,
 * discovers namespaces, and computes shared namespace candidates.
 */
export function walkAll(options: WalkerOptions): ProjectAnalysis {
  const rootDir = options.rootDir ?? process.cwd();
  const extractionScope = options.extractionScope ?? 'global';

  // Find page entry points
  const entryFiles = globSync(options.pages, { cwd: rootDir, absolute: true })
    .map((entry) => path.resolve(entry));

  // Walk each route
  const session = createWalkSession(
    {
      rootDir,
      extractionScope,
      hookSources: options.hookSources,
      keyFields: options.keyFields,
      aliases: options.aliases,
      cache: options.cache,
    },
    new Set(entryFiles),
  );
  const routes = entryFiles.map((entry) => walkRouteIn(session, entry, rootDir));

  // Discover namespaces
  const localesPath = path.isAbsolute(options.localesDir)
    ? options.localesDir
    : path.join(rootDir, options.localesDir);
  const availableNamespaces = discoverNamespaces(
    localesPath,
    options.defaultLocale,
  );

  // Deduplicate all keys across routes. Routes share most of their files, so
  // go by file: a big project has millions of route/key pairs.
  const allKeysMap = new Map<string, ExtractedKey>();
  const namespacesByFile = new Map<string, Set<string>>();
  for (const route of routes) {
    for (const filePath of route.files) {
      if (namespacesByFile.has(filePath)) continue;
      const keys = session.load(filePath)?.keys ?? [];
      mergeKeys(allKeysMap, keys);
      namespacesByFile.set(filePath, new Set(keys.map((key) => key.key.split('.')[0])));
    }
  }
  const allKeys = Array.from(allKeysMap.values());

  // Compute shared namespaces (used by >50% of routes)
  const sharedNamespaces: string[] = [];
  if (routes.length > 0) {
    const nsCounts = new Map<string, number>();
    for (const route of routes) {
      const routeNamespaces = new Set<string>();
      for (const filePath of route.files) {
        for (const ns of namespacesByFile.get(filePath) ?? []) {
          if (ns) routeNamespaces.add(ns);
        }
      }
      for (const ns of routeNamespaces) {
        nsCounts.set(ns, (nsCounts.get(ns) ?? 0) + 1);
      }
    }

    const threshold = routes.length / 2;
    for (const [ns, count] of nsCounts) {
      if (count > threshold) {
        sharedNamespaces.push(ns);
      }
    }
    sharedNamespaces.sort();
  }

  return {
    routes,
    availableNamespaces,
    allKeys,
    sharedNamespaces,
  };
}
