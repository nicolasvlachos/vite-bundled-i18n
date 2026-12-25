import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin, ResolvedConfig, ViteDevServer } from 'vite';
import { flattenKeys, pruneNamespace } from '../extractor/bundle-generator';
import {
  keyMatchesPattern,
  normalizeDictionaries,
  resolveDictionaryOwnership,
} from '../extractor/dictionary-ownership';
import {
  extractPlaceholders,
  flattenToKeyPaths,
  flattenToLeafValues,
  generateTypes,
  writeRuntimeConst,
  runtimePathFromTypesPath,
} from '../extractor/type-generator';
import type { I18nSharedConfig } from '../core/config';
import { I18N_DEV_UPDATE_EVENT, type I18nDevUpdatePayload } from '../core/runtime-env';
import { createDevAnalysis, type DevAnalysis } from './devAnalysis';
import { buildDevDiagnostics } from './devDiagnostics';
import {
  buildScopePlans,
  inferScopeNamespace,
  type ScopeBundlePlan,
} from '../extractor/scope-bundles';
import type { CacheOptionInput } from '../extractor/cache-config';
import { flattenNamespaceInto } from '../extractor/locale-store';
import { collectUsedKeys } from '../extractor/template-keys';
import { buildScopeMap, type PageIdentifierFn } from '../extractor/scope-map';

/**
 * Configuration for the i18n dev plugin.
 */
export type I18nDevPluginConfig = I18nSharedConfig;

/**
 * Vite dev plugin that serves combined translation bundles.
 *
 * Instead of the browser making N separate HTTP requests for N namespace
 * files, this plugin intercepts requests to `/__i18n/` and serves all
 * requested namespaces combined into a single JSON response.
 *
 * Three types of bundles:
 *
 * **Named dictionary bundle** (`/__i18n/{locale}/_dict/{name}.json`):
 * Loads only the namespaces belonging to a specific named dictionary.
 * Each dictionary is loaded independently with its own priority.
 *
 * **Scope bundle** (`/__i18n/{locale}/{scope}.json`):
 * Loads the namespace inferred from the scope's first segment. For example,
 * `/__i18n/en/products.show.json` reads `locales/en/products.json` and
 * returns `{ "products": { ... } }`.
 *
 * In production (Group 2+), the Vite build plugin will generate these bundles
 * statically with tree-shaking. This dev plugin is the runtime equivalent —
 * same URL pattern, no tree-shaking, but demonstrates the loading strategy.
 *
 * @param config - Plugin configuration
 * @returns A Vite plugin
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import { i18nDevPlugin } from './src/plugin/devPlugin';
 *
 * export default defineConfig({
 *   plugins: [
 *     react(),
 *     i18nDevPlugin({
 *       localesDir: 'locales',
 *       dictionaries: {
 *         global: { keys: ['shared', 'global', 'actions'] },
 *         admin: { keys: ['admin'] },
 *       },
 *     }),
 *   ],
 * });
 * ```
 */
export interface I18nDevPluginOptions {
  assetsDir?: string;
  /** Route/page entry globs used for devtools route diagnostics. */
  pages?: string[];
  /** Default locale for type generation. Required for dev-time autocomplete. */
  defaultLocale?: string;
  /** Extraction scope used by the walker for devtools diagnostics. */
  extractionScope?: 'global' | 'scoped';
  /** Path to write generated types. Defaults to `.i18n/i18n.d.ts`. */
  typesOutPath?: string;
  /**
   * Emit translation bundles as static JSON files into `public/__i18n/`.
   * Only needed for sidecar setups (e.g. Laravel) where the app server
   * serves assets from the public directory instead of Vite's middleware.
   * Default: false — the Vite middleware serves bundles on demand.
   */
  emitPublicAssets?: boolean;
  /** Show devtools toggle button and drawer. Default: true in dev. */
  devBar?: boolean;
  /**
   * Extraction cache control. Accepts:
   * - `true` (or omitted): cache on with defaults
   * - `false`: cache off
   * - object: fine-grained control (see {@link CacheOptionInput})
   *
   * The extraction cache persists AST analysis between runs so warm dev
   * starts skip the walk. Env vars (`VITE_I18N_NO_CACHE`,
   * `VITE_I18N_CLEAR_CACHE`, `VITE_I18N_CACHE_DEBUG`) always take precedence.
   */
  cache?: CacheOptionInput;
  /**
   * Custom page identifier resolver. Mirrors the build plugin option so
   * the dev-served `/__i18n/scope-map.json` uses the same keys as the
   * built asset.
   */
  pageIdentifier?: PageIdentifierFn;
}

const DEV_EMITTED_FILES_MANIFEST = '.vite-bundled-i18n-dev-files.json';

/** Groups the modules Vite processes for one edit into a single refresh. */
const SOURCE_REFRESH_DELAY_MS = 20;

/**
 * One parsed locale file, cached by the dev plugin instance. `mtimeMs` and
 * `size` re-validate the entry against disk on every use, so a write the
 * watcher hasn't reported yet is still picked up. Values are shared between
 * requests and treated as read-only.
 */
interface CachedNamespaceFile {
  mtimeMs: number;
  size: number;
  data: Record<string, unknown> | undefined;
  /** `flattenKeys(data)`, computed on first use. */
  flatKeys?: string[];
  /** Hash of what generated types read from this file, computed on first use. */
  typeSignature?: string;
}

/**
 * Hash of everything `generateTypes` takes from one namespace file: its key
 * paths and the `{{placeholder}}` names of each value. Two versions with the
 * same signature produce the same generated types, so a value-only edit
 * that keeps the placeholders doesn't need a types rebuild.
 */
function typeSignatureOf(data: unknown): string {
  const isObject = data !== null && typeof data === 'object' && !Array.isArray(data);
  const keyPaths = isObject ? flattenToKeyPaths(data as object) : [];
  const params: Array<[string, string[]]> = [];
  if (isObject) {
    for (const [keyPath, value] of flattenToLeafValues(data as object)) {
      const placeholders = extractPlaceholders(value);
      if (placeholders.length > 0) params.push([keyPath, placeholders]);
    }
  }
  return crypto.createHash('sha1').update(JSON.stringify([keyPaths, params])).digest('hex');
}

/**
 * Whether a dictionary rule could include any key of `namespace`, i.e.
 * whether that dictionary's bundle depends on the namespace file. Mirrors
 * `keyMatchesPattern` for a key `${namespace}.<anything>`.
 */
function ruleMayIncludeNamespace(include: readonly string[], namespace: string): boolean {
  const nsPrefix = `${namespace}.`;
  const nsHead = namespace.split('.')[0];
  return include.some((pattern) => {
    if (pattern.includes('.')) {
      if (pattern.endsWith('*')) {
        const prefix = pattern.slice(0, -1);
        return prefix.startsWith(nsPrefix) || nsPrefix.startsWith(prefix);
      }
      return pattern.startsWith(nsPrefix);
    }
    if (pattern.endsWith('*')) return nsHead.startsWith(pattern.slice(0, -1));
    return nsHead === pattern;
  });
}

/**
 * Fast rejection filter for the transform hook. Vite calls `transform` for
 * every module it processes, including virtual ids, assets, and deps from
 * `node_modules`. We only care about user source files that could contain
 * `t()` / `useI18n()` calls.
 */
const EXTRACTABLE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs']);
function shouldExtractId(id: string, rootDir: string): boolean {
  if (!id) return false;
  if (id.startsWith('\0')) return false;            // virtual module
  if (id.includes('?')) return false;               // Vite query params
  if (!path.isAbsolute(id)) return false;           // bare specifiers, data: urls, etc.
  if (id.includes(`${path.sep}node_modules${path.sep}`)) return false;
  if (!id.startsWith(rootDir + path.sep) && id !== rootDir) return false;
  return EXTRACTABLE_EXTENSIONS.has(path.extname(id));
}
export function i18nDevPlugin(config: I18nDevPluginConfig, options?: I18nDevPluginOptions): Plugin {
  let projectRoot = '';
  let publicAssetsDir: string | undefined;
  let typesOutPath = '';
  let logger: ResolvedConfig['logger'] | undefined;
  /** Unreadable locale files and the mtime they were reported for. */
  const reportedFiles = new Map<string, number>();
  let warnedAboutMissingPublicDir = false;
  let project: DevAnalysis | undefined;
  let devServer: ViteDevServer | undefined;
  /** {@link DevAnalysis.signature} the browser's translations are based on. */
  let publishedSignature: string | undefined;
  let sourceRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingAddRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingAddRefresh:
    | {
      changedFile: string;
      locales: string[] | undefined;
      reason: 'locale' | 'routes';
    }
    | undefined;
  const assetsPrefix = `/${options?.assetsDir ?? '__i18n'}/`;
  const defaultLocale = options?.defaultLocale ?? 'en';
  const shouldEmitPublicAssets = options?.emitPublicAssets === true;

  // Cache normalizeDictionaries() — it's pure and config doesn't change.
  let cachedDictionaryRules: ReturnType<typeof normalizeDictionaries> | undefined;
  function getDictionaryRules() {
    if (!cachedDictionaryRules) {
      cachedDictionaryRules = normalizeDictionaries(config.dictionaries);
    }
    return cachedDictionaryRules;
  }

  // Cache diagnostics payload — invalidated on locale file changes.
  let cachedDiagnostics: ReturnType<typeof buildDevDiagnostics> | undefined;

  // Parsed locale files, keyed by absolute path. Entries re-validate against
  // mtime + size on every read, and the watcher drops a file's entry on
  // change / add / unlink.
  const namespaceFileCache = new Map<string, CachedNamespaceFile>();

  // Signature of the inputs behind the last generated types (default-locale
  // key paths + placeholders, scopes and page map). Equal signature → the
  // types file would be byte-identical, so regenerateTypes skips the work.
  let lastTypesSignature: string | undefined;

  // Cache of (scope → set of cross-ns extras namespaces) for this project,
  // used only when crossNamespacePacking is enabled. Invalidated whenever
  // locale or page source files change. Keyed by scope string.
  let cachedExtrasByScope: Map<string, Set<string>> | undefined;
  let cachedExtrasByNamespace: Map<string, Set<string>> | undefined;

  // Cached scope-map payload. Invalidated alongside diagnostics so the
  // transform hook's "keys changed" signal naturally refreshes it.
  let cachedScopeMap: ReturnType<typeof buildScopeMap> | undefined;

  // Cached scope plans derived from the same analysis as the scope-map
  // payload. Used by `buildScopeBundle` to tree-shake dev responses —
  // same plans the production build uses. Empty list when `options.pages`
  // isn't configured (dev plugin standalone, no analysis available).
  let cachedScopePlans: ScopeBundlePlan[] | undefined;

  // Dictionary ownership cache derived from the same analysis as the scope
  // plans. Used by `buildScopeBundle` to skip keys that a dictionary already
  // ships globally — matches production's bundle-generator / compiler
  // filter. Invalidates alongside scope plans since it's derived from the
  // same walked keys.
  let cachedOwnership: ReturnType<typeof resolveDictionaryOwnership> | undefined;

  function getRequestPath(url: string): string {
    const queryIndex = url.indexOf('?');
    const hashIndex = url.indexOf('#');
    const cutIndex = [queryIndex, hashIndex]
      .filter((index) => index !== -1)
      .sort((a, b) => a - b)[0];

    const pathname = cutIndex === undefined
      ? url
      : url.slice(0, cutIndex);

    try {
      return decodeURIComponent(pathname);
    } catch {
      return pathname;
    }
  }

  /**
   * Reads a namespace JSON file from the locales directory.
   * Returns the parsed JSON, or undefined if the file doesn't exist.
   */
  function readNamespaceFile(
    locale: string,
    namespace: string,
  ): Record<string, unknown> | undefined {
    return readNamespaceEntry(locale, namespace)?.data;
  }

  /**
   * Cached parse of `{locales}/{locale}/{namespace}.json`. Re-reads only when
   * the file's mtime or size changed. Returns undefined for a missing file.
   *
   * A file with a syntax error is reported and answered with its last valid
   * version: half-finished JSON shouldn't turn the page into raw keys.
   */
  function readNamespaceEntry(
    locale: string,
    namespace: string,
  ): CachedNamespaceFile | undefined {
    const filePath = path.join(
      resolveLocalesPath(),
      locale,
      `${namespace}.json`,
    );

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      namespaceFileCache.delete(filePath);
      return undefined;
    }

    const cached = namespaceFileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached;
    }

    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const entry: CachedNamespaceFile = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        data: JSON.parse(content),
      };
      namespaceFileCache.set(filePath, entry);
      return entry;
    } catch (error) {
      if (reportedFiles.get(filePath) !== stat.mtimeMs) {
        reportedFiles.set(filePath, stat.mtimeMs);
        logger?.warn(
          `[vite-bundled-i18n] Could not read ${path.relative(projectRoot, filePath)}: `
          + `${error instanceof Error ? error.message : String(error)}. `
          + (cached ? 'Using its last valid version.' : 'Its translations are missing until this is fixed.'),
        );
      }
      return cached;
    }
  }

  /** `flattenKeys` of a cached namespace file, memoised on the entry. */
  function flatKeysOf(entry: CachedNamespaceFile): string[] {
    entry.flatKeys ??= flattenKeys(entry.data);
    return entry.flatKeys;
  }

  function resolveLocalesPath(): string {
    return path.isAbsolute(config.localesDir)
      ? config.localesDir
      : path.resolve(projectRoot, config.localesDir);
  }

  function resolveTypesOutPath(): string {
    const generatedOutDir = path.resolve(projectRoot, '.i18n');
    return options?.typesOutPath
      ? path.resolve(projectRoot, options.typesOutPath)
      : path.resolve(generatedOutDir, 'i18n-generated.ts');
  }

  function resolvePublicAssetsDir(resolvedConfig: ResolvedConfig): string | undefined {
    if (typeof resolvedConfig.publicDir === 'string' && resolvedConfig.publicDir.length > 0) {
      const resolvedPublicDir = path.isAbsolute(resolvedConfig.publicDir)
        ? resolvedConfig.publicDir
        : path.resolve(resolvedConfig.root, resolvedConfig.publicDir);
      return path.resolve(resolvedPublicDir, options?.assetsDir ?? '__i18n');
    }

    const fallbackPublicDir = path.resolve(resolvedConfig.root, 'public');
    if (fs.existsSync(fallbackPublicDir) && fs.statSync(fallbackPublicDir).isDirectory()) {
      return path.resolve(fallbackPublicDir, options?.assetsDir ?? '__i18n');
    }

    return undefined;
  }

  function listLocales(): string[] {
    try {
      return fs.readdirSync(resolveLocalesPath(), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }

  function getDiagnosticsPayload() {
    if (!cachedDiagnostics) {
      cachedDiagnostics = buildDevDiagnostics({
        analysis: project?.walked(),
        defaultLocale,
        localesDir: resolveLocalesPath(),
        sharedConfig: config,
      });
    }
    return cachedDiagnostics;
  }

  /** Drop what depends on both the analysis and the contents of locale files. */
  function invalidateScopePlans(): void {
    cachedDiagnostics = undefined;
    cachedExtrasByScope = undefined;
    cachedExtrasByNamespace = undefined;
    cachedScopePlans = undefined;
    cachedOwnership = undefined;
  }

  /** Drop everything derived from the project analysis. */
  function invalidateDerivedCaches(): void {
    invalidateScopePlans();
    cachedScopeMap = undefined;
  }

  /**
   * Compute (and cache) dictionary ownership over every statically extracted
   * key in the project. Mirrors production's emit pipeline, which filters
   * scope-bundle and cross-ns-extras keys through `ownership.keyOwner` so
   * dictionary-claimed keys aren't duplicated into every per-page bundle.
   *
   * Shares invalidation with `cachedScopePlans` — they derive from the same
   * walked extraction data, so any source edit that changes a plan also
   * changes ownership.
   *
   * Returns an empty ownership when no analysis is available (standalone
   * dev plugin without `options.pages`); the caller's filter then becomes
   * a no-op and behavior degrades gracefully to "ship everything".
   */
  function getOwnershipCached(): ReturnType<typeof resolveDictionaryOwnership> {
    if (cachedOwnership) return cachedOwnership;

    // Walking unconditionally would duplicate getScopePlansCached's work;
    // piggyback on its analysis. If plans aren't cached yet we'd still need
    // to walk ourselves — but getScopePlansCached runs on the first
    // buildScopeBundle request, so by the time the lean filter needs
    // ownership the plans (and thus extraction data) are already warm.
    const plans = getScopePlansCached();
    const allKeys = new Set<string>();
    for (const plan of plans) {
      for (const key of plan.keys) allKeys.add(key);
      for (const keys of plan.extras.values()) {
        for (const key of keys) allKeys.add(key);
      }
    }
    cachedOwnership = resolveDictionaryOwnership(allKeys, config.dictionaries);
    return cachedOwnership;
  }

  /**
   * Compute (and cache) the scope plans for the project — same shape the
   * production build uses. Each plan carries a scope's primary keys + any
   * cross-ns extras. Empty array when `options.pages` isn't configured,
   * so `buildScopeBundle` can detect the "no analysis" case and fall back
   * to full namespaces for safety.
   *
   * The cache invalidates with the rest of the diagnostics cache (via
   * locale-file changes and the Vite transform hook on source edits), so
   * plans stay in sync with the extraction state.
   */
  function getScopePlansCached(): ScopeBundlePlan[] {
    if (!cachedScopePlans) {
      const analysis = project?.current();
      cachedScopePlans = analysis
        ? buildScopePlans(analysis, collectUsedKeys(analysis, localeKeysOf), {
          crossNamespacePacking: config.bundling?.crossNamespacePacking,
        })
        : [];
    }
    return cachedScopePlans;
  }

  /** Fully qualified keys any locale has in a namespace, for template keys. */
  function localeKeysOf(namespace: string): Iterable<string> {
    const keys = new Map<string, string>();
    for (const locale of listLocales()) {
      const data = readNamespaceFile(locale, namespace);
      if (data) flattenNamespaceInto(keys, data, `${namespace}.`);
    }
    return keys.keys();
  }

  /**
   * Return the legacy "shared namespaces" heuristic (namespaces used by
   * >50% of routes). Production's `generateBundles` uses this to decide
   * whether a scope's primary/extra namespace keys should be filtered out
   * in favor of a shared dictionary bundle — but ONLY when no named
   * dictionaries are configured. With named dictionaries this is an empty
   * set and the filter is a no-op.
   *
   * Dev must mirror this to keep `dev shape ≡ prod shape` across all
   * three config topologies (named dicts, inferred-shared, neither).
   */
  function getSharedNamespaces(): readonly string[] {
    return project?.current()?.sharedNamespaces ?? [];
  }

  function getScopeMapPayload(): ReturnType<typeof buildScopeMap> {
    if (!cachedScopeMap) {
      // Without pages there is nothing to walk; emit a valid but empty map.
      const analysis = project?.current();
      cachedScopeMap = analysis
        ? buildScopeMap(analysis, {
          rootDir: projectRoot,
          defaultLocale,
          dictionaries: config.dictionaries,
          pageIdentifier: options?.pageIdentifier,
        })
        : { version: 1, defaultLocale, pages: {} };
    }
    return cachedScopeMap;
  }

  /**
   * Compute (and cache) which foreign namespaces each scope references —
   * only when `bundling.crossNamespacePacking` is enabled. The dev scope-
   * bundle responder unions these in so cross-namespace keys resolve in
   * dev with the same semantics as the built assets.
   *
   * Returns two indexes:
   * - `byScope`: used when the runtime fetches `/__i18n/{locale}/{scope}.json`.
   * - `byNamespace`: used when the runtime is in devNamespaceMode and fetches
   *   `/__i18n/{locale}/_scope/{namespace}.json` — we union extras across all
   *   scopes that share that primary namespace, since one namespace file backs
   *   many scopes in dev.
   *
   * Walking requires `options.pages` globs. If not provided (dev plugin used
   * without the main i18nPlugin), returns empty indexes and the flag has no
   * dev-mode effect.
   */
  function getExtrasIndex(): {
    byScope: Map<string, Set<string>>;
    byNamespace: Map<string, Set<string>>;
  } {
    if (!cachedExtrasByScope || !cachedExtrasByNamespace) {
      cachedExtrasByScope = new Map();
      cachedExtrasByNamespace = new Map();

      if (config.bundling?.crossNamespacePacking) {
        for (const plan of getScopePlansCached()) {
          cachedExtrasByScope.set(plan.scope, new Set(plan.extras.keys()));

          let nsBucket = cachedExtrasByNamespace.get(plan.namespace);
          if (!nsBucket) {
            nsBucket = new Set<string>();
            cachedExtrasByNamespace.set(plan.namespace, nsBucket);
          }
          for (const ns of plan.extras.keys()) nsBucket.add(ns);
        }
      }
    }
    return { byScope: cachedExtrasByScope, byNamespace: cachedExtrasByNamespace };
  }

  function writeTextFileIfChanged(outputPath: string, content: string): void {
    try {
      if (fs.readFileSync(outputPath, 'utf-8') === content) {
        return;
      }
    } catch {
      // Ignore missing files and continue writing.
    }

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, content, 'utf-8');
  }

  function regenerateTypes() {
    try {
      // Fold page-scope metadata into the generated types when available,
      // so `PAGE_SCOPE_MAP` / `I18nPageIdentifier` stay in sync with what
      // the runtime endpoint reports. Falls back to a bare scope list when
      // pages aren't configured.
      const scopeMap = getScopeMapPayload();
      const pageScopeMap: Record<string, readonly string[]> = {};
      const scopes = new Set<string>();
      for (const [id, entry] of Object.entries(scopeMap.pages)) {
        pageScopeMap[id] = entry.scopes;
        for (const s of entry.scopes) scopes.add(s);
      }
      const typesOutPath = resolveTypesOutPath();
      const runtimePath = runtimePathFromTypesPath(typesOutPath);
      const hasPageMap = Object.keys(pageScopeMap).length > 0;
      const sortedScopes = [...scopes].sort();

      // Skip when nothing generateTypes reads has changed (e.g. a value-only
      // edit, or any edit outside the default locale). The signature is
      // computed before generating, so an edit racing this call can only
      // cause an extra rebuild later, never a missed one.
      const signature = computeTypesSignature(JSON.stringify([sortedScopes, pageScopeMap]));
      if (
        signature !== undefined
        && signature === lastTypesSignature
        && fs.existsSync(typesOutPath)
        && fs.existsSync(runtimePath)
      ) {
        return;
      }

      writeTextFileIfChanged(
        typesOutPath,
        generateTypes(
          resolveLocalesPath(),
          defaultLocale,
          scopes.size > 0 ? sortedScopes : undefined,
          hasPageMap ? pageScopeMap : undefined,
        ),
      );
      // Runtime `.js` companion for the `vite-bundled-i18n/generated`
      // resolve.alias — Vite can't resolve tsconfig-path aliases on its own.
      writeRuntimeConst(
        runtimePath,
        hasPageMap ? pageScopeMap : undefined,
      );
      lastTypesSignature = signature;
    } catch {
      // Silently skip if locales dir doesn't exist yet
    }
  }

  /**
   * Signature of every input `generateTypes` uses: the default locale's
   * namespace files (key paths + placeholders) plus the scope/page data.
   * Reads files through the cache, so unchanged files cost one `stat`.
   * Undefined when a file can't be read; the caller then regenerates.
   */
  function computeTypesSignature(scopeData: string): string | undefined {
    try {
      const files = fs.readdirSync(path.join(resolveLocalesPath(), defaultLocale))
        .filter((file) => file.endsWith('.json'))
        .sort();
      const hash = crypto.createHash('sha1').update(scopeData);
      for (const file of files) {
        const namespace = file.slice(0, -'.json'.length);
        const entry = readNamespaceEntry(defaultLocale, namespace);
        if (!entry) return undefined;
        entry.typeSignature ??= typeSignatureOf(entry.data);
        hash.update(`\0${namespace}\0${entry.typeSignature}`);
      }
      return hash.digest('hex');
    } catch {
      return undefined;
    }
  }

  function readManagedDevFiles(manifestPath: string): string[] | undefined {
    try {
      return JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as string[];
    } catch {
      return undefined;
    }
  }

  /**
   * Deletes the files listed in the emitted-files manifest, except `keep`.
   * With an empty `keep` it removes everything (shutdown).
   */
  function removeManagedDevFiles(manifestPath: string, keep: ReadonlySet<string> = new Set()): void {
    const previousFiles = readManagedDevFiles(manifestPath);
    if (!previousFiles) return;

    for (const relativeFile of previousFiles) {
      if (!publicAssetsDir) break;
      if (keep.has(relativeFile)) continue;
      const fullPath = path.join(publicAssetsDir, relativeFile);
      try {
        fs.rmSync(fullPath, { force: true });
      } catch {
        // Ignore stale cleanup failures and continue regenerating files.
      }
    }
  }

  function cleanupDevAssets(): void {
    if (!publicAssetsDir) return;

    const manifestPath = path.join(publicAssetsDir, DEV_EMITTED_FILES_MANIFEST);
    removeManagedDevFiles(manifestPath);

    try {
      fs.rmSync(publicAssetsDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures on shutdown.
    }
  }

  function inferChangedLocales(filePath: string): string[] | undefined {
    const normalizedPath = path.resolve(filePath);
    const localesRoot = `${resolveLocalesPath()}${path.sep}`;
    if (!normalizedPath.startsWith(localesRoot)) {
      return undefined;
    }

    const relativePath = normalizedPath.slice(localesRoot.length);
    const locale = relativePath.split(path.sep)[0];
    return locale ? [locale] : undefined;
  }

  function writeDevAsset(
    relativeFilePath: string,
    payload: unknown,
    writtenFiles: Set<string>,
  ): void {
    if (!publicAssetsDir) return;

    const outputPath = path.join(publicAssetsDir, relativeFilePath);
    writeTextFileIfChanged(outputPath, `${JSON.stringify(payload, null, 2)}\n`);
    writtenFiles.add(relativeFilePath);
  }

  function emitDevAssets(): void {
    if (!shouldEmitPublicAssets) return;

    if (!publicAssetsDir) {
      if (!warnedAboutMissingPublicDir) {
        logger?.warn(
          'vite-bundled-i18n: emitPublicAssets is enabled but no public directory could be resolved. ' +
          'Falling back to Vite-only middleware for /__i18n/* requests.',
        );
        warnedAboutMissingPublicDir = true;
      }
      return;
    }

    const diagnostics = {
      available: false,
      message: 'Route diagnostics are generated on demand by the devtools endpoint.',
      availableNamespaces: [] as string[],
      sharedNamespaces: [] as string[],
      routes: [] as unknown[],
      dictionaries: [] as unknown[],
      collisions: [] as unknown[],
    };
    const manifestPath = path.join(publicAssetsDir, DEV_EMITTED_FILES_MANIFEST);
    const writtenFiles = new Set<string>();

    fs.mkdirSync(publicAssetsDir, { recursive: true });

    // Write the new set first (unchanged files are left alone), then delete
    // only files that are no longer produced. Pages fetching translations
    // mid-refresh never hit a missing file.
    writeDevAsset('__dev/analysis.json', diagnostics, writtenFiles);

    const locales = listLocales();
    const rules = getDictionaryRules();

    for (const locale of locales) {
      for (const rule of rules) {
        writeDevAsset(
          path.join(locale, '_dict', `${rule.name}.json`),
          buildDictionaryBundle(locale, rule.name),
          writtenFiles,
        );
      }

      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(resolveLocalesPath(), locale))
          .filter((file) => file.endsWith('.json'))
          .sort();
      } catch {
        files = [];
      }

      for (const file of files) {
        const namespace = file.slice(0, -'.json'.length);
        writeDevAsset(
          path.join(locale, '_scope', `${namespace}.json`),
          buildScopeBundle(locale, namespace, 'namespace'),
          writtenFiles,
        );
      }
    }

    removeManagedDevFiles(manifestPath, writtenFiles);

    writeTextFileIfChanged(
      manifestPath,
      `${JSON.stringify([...writtenFiles].sort(), null, 2)}\n`,
    );
  }

  /**
   * Re-emits only the public dev files that can contain `namespace` for
   * `locale`: its own `_scope` file, the `_scope` files of namespaces that
   * pack it as a cross-namespace extra, and the dictionaries whose include
   * rules can match it. Unchanged content isn't rewritten.
   */
  function emitDevAssetsForNamespace(locale: string, namespace: string): void {
    if (!shouldEmitPublicAssets || !publicAssetsDir) return;

    const manifestPath = path.join(publicAssetsDir, DEV_EMITTED_FILES_MANIFEST);
    const managed = readManagedDevFiles(manifestPath);
    if (!managed) {
      emitDevAssets();
      return;
    }

    const writtenFiles = new Set<string>();
    const localeDir = path.join(resolveLocalesPath(), locale);
    const emitScopeFile = (ns: string) => {
      if (!fs.existsSync(path.join(localeDir, `${ns}.json`))) return;
      writeDevAsset(
        path.join(locale, '_scope', `${ns}.json`),
        buildScopeBundle(locale, ns, 'namespace'),
        writtenFiles,
      );
    };

    emitScopeFile(namespace);
    for (const owner of namespacesPackingExtra(namespace)) {
      if (owner !== namespace) emitScopeFile(owner);
    }

    for (const rule of getDictionaryRules()) {
      if (!ruleMayIncludeNamespace(rule.include, namespace)) continue;
      writeDevAsset(
        path.join(locale, '_dict', `${rule.name}.json`),
        buildDictionaryBundle(locale, rule.name),
        writtenFiles,
      );
    }

    const managedSet = new Set(managed);
    if ([...writtenFiles].some((file) => !managedSet.has(file))) {
      for (const file of writtenFiles) managedSet.add(file);
      writeTextFileIfChanged(
        manifestPath,
        `${JSON.stringify([...managedSet].sort(), null, 2)}\n`,
      );
    }
  }

  /**
   * Primary namespaces whose dev scope bundles can inline `namespace` as a
   * cross-namespace extra: from the lean-path scope plans and from the
   * full-namespace fallback's extras index. Both are cached analysis data.
   */
  function namespacesPackingExtra(namespace: string): Set<string> {
    const owners = new Set<string>();
    if (config.bundling?.dev?.leanBundles !== false) {
      for (const plan of getScopePlansCached()) {
        if (plan.extras.has(namespace)) owners.add(plan.namespace);
      }
    }
    if (config.bundling?.crossNamespacePacking) {
      for (const [owner, extras] of getExtrasIndex().byNamespace) {
        if (extras.has(namespace)) owners.add(owner);
      }
    }
    return owners;
  }

  /** Full refresh: startup, and locale files added or removed. */
  function refreshDevArtifacts(): void {
    project?.invalidate();
    invalidateDerivedCaches();
    regenerateTypes();
    emitDevAssets();
  }

  /**
   * Refresh after source edits, once a burst of them has settled. When pages
   * use other keys or scopes than before, the browser is told to reload its
   * translations: the bundles it has don't contain the new keys.
   */
  function scheduleSourceRefresh(changedFile: string): void {
    clearTimeout(sourceRefreshTimer);
    sourceRefreshTimer = setTimeout(() => {
      project?.persistSoon();
      const signature = project?.signature();
      if (signature === publishedSignature) return;
      publishedSignature = signature;

      regenerateTypes();
      emitDevAssets();
      sendUpdate({ reason: 'routes', changedFile });
    }, SOURCE_REFRESH_DELAY_MS);
    sourceRefreshTimer.unref?.();
  }

  /** Tell connected browsers to load their translations again. */
  function sendUpdate(update: Omit<I18nDevUpdatePayload, 'generatedAt'>): void {
    devServer?.ws.send({
      type: 'custom',
      event: I18N_DEV_UPDATE_EVENT,
      data: { ...update, generatedAt: new Date().toISOString() },
    });
  }

  /**
   * Refresh after an existing `{locale}/{namespace}.json` changed. The
   * namespace set is unchanged, so the walked analysis stays valid. Scope
   * plans are matched again because a template key (`status.${s}`) can use a
   * key that was just added. Types regenerate only if the change affects
   * them, and only the public files that can contain this namespace are
   * re-emitted.
   */
  function refreshAfterNamespaceChange(locale: string, namespace: string): void {
    invalidateScopePlans();
    regenerateTypes();
    emitDevAssetsForNamespace(locale, namespace);
  }

  /**
   * `{locale, namespace}` for a file directly inside a locale directory
   * (`{locales}/{locale}/{namespace}.json`); undefined otherwise.
   */
  function parseLocaleFile(filePath: string): { locale: string; namespace: string } | undefined {
    const relative = path.relative(resolveLocalesPath(), filePath);
    const parts = relative.split(path.sep);
    if (parts.length !== 2 || parts[0] === '..' || !parts[0] || !parts[1].endsWith('.json')) {
      return undefined;
    }
    return { locale: parts[0], namespace: parts[1].slice(0, -'.json'.length) };
  }

  /**
   * Builds a named dictionary bundle — only the namespaces belonging
   * to a specific dictionary, keyed by namespace name.
   */
  function buildDictionaryBundle(
    locale: string,
    dictName: string,
  ): Record<string, unknown> {
    const rule = getDictionaryRules().find((entry) => entry.name === dictName);
    if (!rule) return {};

    const localeDir = path.join(resolveLocalesPath(), locale);
    let files: string[] = [];
    try {
      files = fs.readdirSync(localeDir).filter((file) => file.endsWith('.json'));
    } catch {
      return {};
    }

    const bundle: Record<string, unknown> = {};
    for (const file of files) {
      const ns = file.slice(0, -'.json'.length);
      const entry = readNamespaceEntry(locale, ns);
      const data = entry?.data;
      if (!entry || !data) continue;

      const matchedSubKeys = flatKeysOf(entry)
        .filter((subKey) => rule.include.some((pattern) => keyMatchesPattern(`${ns}.${subKey}`, pattern)));
      if (matchedSubKeys.length === 0) continue;

      bundle[ns] = pruneNamespace(data, matchedSubKeys);
    }
    return bundle;
  }

  /**
   * Builds a scope bundle — reads the namespace file(s) inferred from
   * the scope and returns them keyed by namespace name.
   *
   * The first segment of the scope is the namespace:
   *   'products.show' → reads products.json → { products: { ... } }
   *
   * When `bundling.crossNamespacePacking` is enabled and a scope references
   * foreign namespaces, those are included too (full data — dev doesn't
   * tree-shake). For the `_scope/{namespace}` endpoint used in devNamespaceMode,
   * we union extras across every scope that shares this primary namespace.
   */
  /**
   * Build the payload for a dev scope-bundle request.
   *
   * By default (`bundling.dev.leanBundles: true`) the response is
   * tree-shaken per route using the walker's extraction data — matches
   * the production build's shape and keeps large-app dev payloads small.
   * When lean mode is disabled or no plans are available (e.g. pages
   * aren't configured), falls back to full namespaces for safety.
   */
  function buildScopeBundle(
    locale: string,
    scopeOrNamespace: string,
    mode: 'scope' | 'namespace' = 'scope',
  ): Record<string, unknown> {
    const namespace = mode === 'namespace'
      ? scopeOrNamespace
      : inferScopeNamespace(scopeOrNamespace);

    const leanMode = config.bundling?.dev?.leanBundles !== false;
    const bundle: Record<string, unknown> = {};

    // Find the plans that apply to this request. Namespace-mode endpoints
    // (`/_scope/{namespace}`) cover every scope sharing that primary
    // namespace — union their keys and extras. Scope-mode endpoints cover
    // a single scope.
    const plans = leanMode ? getScopePlansCached() : [];
    const relevantPlans = leanMode
      ? plans.filter((p) =>
          mode === 'namespace'
            ? p.namespace === namespace
            : p.scope === scopeOrNamespace,
        )
      : [];

    const primaryData = readNamespaceFile(locale, namespace);

    if (leanMode && relevantPlans.length > 0) {
      // Apply the same two-branch filter prod's `bundle-generator.ts` uses:
      //   1. Dictionary-owned keys (`keyOwner`) — dictionaries ship these
      //      globally, never duplicate into a scope bundle.
      //   2. Legacy inferred-shared namespaces (`sharedNsSet`) — only kicks
      //      in when the project has NO named dictionaries. In that mode
      //      namespaces used by >50% of routes get their own shared bundle;
      //      scope bundles must exclude their keys so there's no overlap.
      //
      // With named dictionaries configured (the common case), `sharedNsSet`
      // is empty and the second branch is a no-op — matches prod exactly.
      const { keyOwner, rules } = getOwnershipCached();
      const hasNamedDictionaries = rules.length > 0;
      const sharedNsSet = hasNamedDictionaries
        ? new Set<string>()
        : new Set(getSharedNamespaces());

      // Tree-shake primary namespace to the route's extracted keys, minus
      // anything dict-owned or shared-inferred for the plan's primary ns.
      const primaryKeys = new Set<string>();
      for (const plan of relevantPlans) {
        if (!hasNamedDictionaries && sharedNsSet.has(plan.namespace)) continue;
        for (const k of plan.keys) {
          if (keyOwner.has(k)) continue;
          primaryKeys.add(k);
        }
      }
      if (primaryData && primaryKeys.size > 0) {
        const subkeys = [...primaryKeys]
          .filter((k) => k.startsWith(`${namespace}.`))
          .map((k) => k.slice(namespace.length + 1));
        if (subkeys.length > 0) {
          bundle[namespace] = pruneNamespace(primaryData, [...new Set(subkeys)]);
        }
      }

      // Cross-namespace extras — skip whole namespaces that are inferred-
      // shared (they go into a legacy shared dictionary bundle instead).
      // Within the remaining namespaces, drop dict-owned keys. Empty-after-
      // filter namespaces are dropped entirely so the response doesn't
      // carry a phantom `{ shared: {} }` entry.
      const extrasByNs = new Map<string, Set<string>>();
      for (const plan of relevantPlans) {
        for (const [extraNs, keys] of plan.extras) {
          if (!hasNamedDictionaries && sharedNsSet.has(extraNs)) continue;
          let set = extrasByNs.get(extraNs);
          if (!set) { set = new Set(); extrasByNs.set(extraNs, set); }
          for (const k of keys) {
            if (keyOwner.has(k)) continue;
            set.add(k);
          }
        }
      }
      for (const [extraNs, keys] of extrasByNs) {
        if (extraNs === namespace) continue;
        if (bundle[extraNs]) continue;
        if (keys.size === 0) continue;
        const extraData = readNamespaceFile(locale, extraNs);
        if (!extraData) continue;
        const subkeys = [...keys]
          .filter((k) => k.startsWith(`${extraNs}.`))
          .map((k) => k.slice(extraNs.length + 1));
        if (subkeys.length > 0) {
          bundle[extraNs] = pruneNamespace(extraData, [...new Set(subkeys)]);
        }
      }

      return bundle;
    }

    // Full-namespace fallback: used when lean mode is disabled OR when no
    // plans are available for this scope/namespace (unknown scope, pages
    // glob not configured, etc.). Preserves the pre-v0.6.1 behavior, with
    // the same dictionary-ownership filter the lean path uses so extras
    // that are fully owned by a dictionary don't duplicate into the bundle.
    if (primaryData) {
      bundle[namespace] = primaryData;
    }

    if (config.bundling?.crossNamespacePacking) {
      const { byScope, byNamespace } = getExtrasIndex();
      const extrasNs = mode === 'namespace'
        ? byNamespace.get(namespace)
        : byScope.get(scopeOrNamespace);
      if (extrasNs) {
        // Mirror the two-branch filter from the lean path:
        //   1. Dictionary-owned keys — but check via rules directly (not
        //      the ownership map) since the full-namespace path includes
        //      keys the extractor never saw.
        //   2. Inferred-shared namespaces when no named dicts are set.
        const rules = getDictionaryRules();
        const hasNamedDictionaries = rules.length > 0;
        const sharedNsSet = hasNamedDictionaries
          ? new Set<string>()
          : new Set(getSharedNamespaces());
        const isDictionaryOwned = (fullKey: string): boolean => {
          for (const rule of rules) {
            const included = rule.include.some((p) => keyMatchesPattern(fullKey, p));
            if (!included) continue;
            const excluded = rule.exclude.some((p) => keyMatchesPattern(fullKey, p));
            if (!excluded) return true;
          }
          return false;
        };

        for (const extraNs of extrasNs) {
          if (extraNs === namespace) continue;
          if (bundle[extraNs]) continue;
          // Inferred-shared namespaces don't ship in scope bundles.
          if (!hasNamedDictionaries && sharedNsSet.has(extraNs)) continue;

          const extraData = readNamespaceFile(locale, extraNs);
          if (!extraData) continue;

          // Fully-owned namespaces are dropped (dictionary covers
          // everything); partially-owned ones get pruned to their non-owned
          // subset so the scope still ships what the dictionary doesn't
          // cover; untouched namespaces (no rule matches) ship whole.
          const flat = flattenKeys(extraData, extraNs);
          const nonOwned = flat.filter((k) => !isDictionaryOwned(k));
          if (nonOwned.length === 0) continue;

          if (nonOwned.length < flat.length) {
            const subkeys = nonOwned.map((k) => k.slice(extraNs.length + 1));
            bundle[extraNs] = pruneNamespace(extraData, subkeys);
          } else {
            bundle[extraNs] = extraData;
          }
        }
      }
    }

    return bundle;
  }

  return {
    name: 'vite-bundled-i18n-dev',
    apply: 'serve',
    config(config) {
      // Mirror the build plugin: alias `vite-bundled-i18n/generated` to the
      // project-local runtime file. Ensures a placeholder exists so Vite's
      // resolver doesn't error on the first navigation before buildStart /
      // configureServer has written the real content.
      const projectRootCfg = config.root ?? process.cwd();
      const generatedDir = path.resolve(projectRootCfg, '.i18n');
      const runtimePath = options?.typesOutPath
        ? runtimePathFromTypesPath(path.resolve(projectRootCfg, options.typesOutPath))
        : path.join(generatedDir, 'i18n-generated.js');
      if (!fs.existsSync(runtimePath)) {
        try { writeRuntimeConst(runtimePath, undefined); } catch { /* non-fatal */ }
      }

      return {
        define: {
          __VITE_I18N_DEV__: JSON.stringify(true),
          __VITE_I18N_DEVBAR__: JSON.stringify(options?.devBar ?? true),
        },
        resolve: {
          alias: {
            'vite-bundled-i18n/generated': runtimePath,
          },
        },
      };
    },
    /**
     * Notices source edits. Vite transforms a changed file when the browser
     * asks for it, which is when its keys start to matter.
     *
     * We never modify the returned code (`return null`).
     */
    transform(_code, id) {
      if (shouldExtractId(id, projectRoot) && project?.noteSourceFile(id)) {
        invalidateDerivedCaches();
        scheduleSourceRefresh(id);
      }
      return null;
    },
    configResolved(resolvedConfig) {
      projectRoot = resolvedConfig.root;
      typesOutPath = resolveTypesOutPath();
      logger = resolvedConfig.logger;
      publicAssetsDir = resolvePublicAssetsDir(resolvedConfig);

      project = createDevAnalysis({
        rootDir: projectRoot,
        localesDir: resolveLocalesPath(),
        defaultLocale,
        pages: options?.pages,
        extractionScope: options?.extractionScope ?? 'global',
        sharedConfig: config,
        aliases: resolvedConfig.resolve?.alias ?? [],
        cache: options?.cache,
      });
    },
    configureServer(server) {
      const localesPath = resolveLocalesPath();
      devServer = server;

      refreshDevArtifacts();
      publishedSignature = project?.signature();
      // Saved now rather than on exit: Ctrl+C ends the process without
      // running exit handlers.
      project?.persist();

      // Watch locale files only — type generation and bundle emission depend on them.
      // Page files are NOT watched: route diagnostics are computed on demand.
      server.watcher.add(localesPath);

      if (shouldEmitPublicAssets) {
        server.httpServer?.once('close', cleanupDevAssets);
        process.once('exit', cleanupDevAssets);
      }

      const scheduleAddRefresh = (
        filePath: string,
        reason: 'locale' | 'routes',
      ) => {
        pendingAddRefresh = {
          changedFile: filePath,
          locales: inferChangedLocales(filePath),
          reason,
        };

        if (pendingAddRefreshTimer) {
          clearTimeout(pendingAddRefreshTimer);
        }

        pendingAddRefreshTimer = setTimeout(() => {
          pendingAddRefreshTimer = undefined;
          const update = pendingAddRefresh;
          pendingAddRefresh = undefined;
          if (!update) return;
          refreshDevArtifacts();
          sendUpdate(update);
        }, 50);
      };

      const refreshOnChange = (event: 'add' | 'change' | 'unlink', filePath: string) => {
        const normalizedPath = path.resolve(filePath);
        const isGeneratedTypesFile = normalizedPath === typesOutPath;
        const isEmittedDevAsset = publicAssetsDir
          ? normalizedPath === publicAssetsDir || normalizedPath.startsWith(`${publicAssetsDir}${path.sep}`)
          : false;
        const isLocaleFile = normalizedPath.startsWith(localesPath) && normalizedPath.endsWith('.json');

        if (isGeneratedTypesFile || isEmittedDevAsset) {
          return;
        }

        if (!isLocaleFile) {
          return;
        }

        // Read again even if two saves share an mtime, but keep the data in
        // case the file is broken now.
        const cachedFile = namespaceFileCache.get(normalizedPath);
        if (cachedFile) cachedFile.mtimeMs = Number.NaN;

        if (event === 'add') {
          scheduleAddRefresh(normalizedPath, 'locale');
          return;
        }

        const localeFile = event === 'change' ? parseLocaleFile(normalizedPath) : undefined;
        if (localeFile) {
          refreshAfterNamespaceChange(localeFile.locale, localeFile.namespace);
        } else {
          refreshDevArtifacts();
        }
        sendUpdate({
          locales: inferChangedLocales(normalizedPath),
          reason: 'locale',
          changedFile: normalizedPath,
        });
      };

      server.watcher.on('change', (filePath) => {
        refreshOnChange('change', filePath);
      });
      server.watcher.on('add', (filePath) => {
        refreshOnChange('add', filePath);
      });
      server.watcher.on('unlink', (filePath) => {
        refreshOnChange('unlink', filePath);
      });

      server.middlewares.use((req, res, next) => {
        const requestPath = req.url ? getRequestPath(req.url) : undefined;

        if (!requestPath?.startsWith(assetsPrefix)) {
          return next();
        }

        const relativePath = requestPath.slice(assetsPrefix.length);

        if (relativePath === '__dev/analysis.json') {
          const diagnostics = getDiagnosticsPayload();
          const json = JSON.stringify(diagnostics);
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(json);
          return;
        }

        // scope-map — keyed by whatever pageIdentifier returned. Handled
        // before the greedy `{locale}/(.+).json` matcher below which would
        // otherwise capture it as locale="scope-map", scope="".
        if (relativePath === 'scope-map.json') {
          const map = getScopeMapPayload();
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(JSON.stringify(map));
          return;
        }

        // Named dictionary: {locale}/_dict/{name}.json
        const dictMatch = relativePath.match(
          /^([^/]+)\/_dict\/([^/]+)\.json$/,
        );
        if (dictMatch) {
          const [, locale, dictName] = dictMatch;
          const bundle = buildDictionaryBundle(locale, dictName);
          const json = JSON.stringify(bundle);
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(json);
          return;
        }

        const devNamespaceMatch = relativePath.match(
          /^([^/]+)\/_scope\/([^/]+)\.json$/,
        );
        if (devNamespaceMatch) {
          const [, locale, namespace] = devNamespaceMatch;
          const bundle = buildScopeBundle(locale, namespace, 'namespace');
          const json = JSON.stringify(bundle);
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(json);
          return;
        }

        // Scope bundle: {locale}/{scope}.json
        const scopeMatch = relativePath.match(
          /^([^/]+)\/(.+)\.json$/,
        );
        if (scopeMatch) {
          const [, locale, scope] = scopeMatch;
          const bundle = buildScopeBundle(locale, scope, 'scope');
          const json = JSON.stringify(bundle);
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(json);
          return;
        }

        next();
      });
    },
    /** Vite calls this when the dev server closes or restarts. */
    closeBundle() {
      clearTimeout(sourceRefreshTimer);
      project?.dispose();
    },
  };
}
