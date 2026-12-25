import type {
  I18nConfig,
  I18nInstance,
  NestedTranslations,
  RuntimeCacheConfig,
} from './types';
import { resolveKey, inferNamespace, extractSubkey } from './resolver';
import { interpolate } from './interpolator';
import {
  compiledTryTranslateFromMap,
  loadCompiledManifest,
  type CompiledManifestModule,
  type CompiledTranslationMap,
} from './compiled-runtime';
import { createDevUpdateHandler } from './live-reload';
import {
  getDefinedDevFlag,
  getHmrClient,
  I18N_DEV_UPDATE_EVENT,
  isDevRuntime,
  type HmrClient,
  type I18nDevUpdatePayload,
} from './runtime-env';
import { createKeyTracker } from './services/key-tracker';
import { createCacheManager, type CacheManager } from './services/cache-manager';
import { createBundleLoader, type CompiledLoader } from './services/bundle-loader';
import { createLocaleManager } from './services/locale-manager';
import { createReadinessGate } from './services/readiness-gate';
import { registerLookupSource, type LookupSource } from './translation-subscription';
import { exposeServerData } from './server-data';

// On import, so that code which creates an instance can already read it.
exposeServerData();

// ---------------------------------------------------------------------------
// Exported helpers
// ---------------------------------------------------------------------------

/**
 * Resolves the requestInit config value to a concrete RequestInit object.
 * Handles static objects, sync functions, and async functions.
 */
export async function resolveRequestInit(
  requestInit: RequestInit | (() => RequestInit | Promise<RequestInit>) | undefined,
): Promise<RequestInit | undefined> {
  return typeof requestInit === 'function' ? requestInit() : requestInit;
}

// ---------------------------------------------------------------------------
// Internal config helpers
// ---------------------------------------------------------------------------

/**
 * Resolves the base path for bundle fetches.
 * Resolution order: config.publicBase > __VITE_I18N_BASE__ > '/__i18n'
 */
function resolveI18nBase(config: I18nConfig): string {
  return config.publicBase ?? (typeof __VITE_I18N_BASE__ !== 'undefined' ? __VITE_I18N_BASE__ : '/__i18n');
}

/**
 * The build-injected compiled manifest URL.
 *
 * - a string: the build wrote compiled modules at that URL
 * - `null`: the build ran and wrote none (`emitCompiled: false`, or shared
 *   `compiled.enabled: false`)
 * - `undefined`: no build define (dev server, tests, non-Vite bundlers)
 */
function getInjectedCompiledManifestUrl(): string | null | undefined {
  return typeof __VITE_I18N_COMPILED_MANIFEST__ !== 'undefined'
    ? __VITE_I18N_COMPILED_MANIFEST__
    : undefined;
}

function shouldUseCompiledRuntime(config: I18nConfig, manifestUrl?: string): boolean {
  const { enabled, manifestUrl: ownManifestUrl, loadManifest } = config.compiled ?? {};
  if (typeof enabled === 'boolean') return enabled;
  if (typeof __VITE_I18N_DEV__ !== 'undefined' ? __VITE_I18N_DEV__ : isDevRuntime()) return false;
  // 'auto' and unset: only when compiled modules can exist. When the build
  // says it wrote none, a derived URL (publicBase, resolveUrl) would point at
  // a missing manifest; only an explicit manifestUrl or loader still counts.
  return !!manifestUrl
    && (getInjectedCompiledManifestUrl() !== null || !!ownManifestUrl || !!loadManifest);
}

/** Whether dev-namespace scope bundles should be used (dev mode without resolveUrl). */
function shouldUseDevNamespaceScopeBundles(config: I18nConfig): boolean {
  if (config.resolveUrl) return false;
  return typeof __VITE_I18N_DEV__ !== 'undefined' ? __VITE_I18N_DEV__ : getDefinedDevFlag() === true;
}

/** Writes nested translations into a compiled map as `prefix.path.to.leaf` entries. */
function flattenInto(
  map: CompiledTranslationMap,
  prefix: string,
  data: NestedTranslations | null | undefined,
): void {
  if (!data) return;
  for (const [key, value] of Object.entries(data)) {
    const fullKey = `${prefix}.${key}`;
    if (typeof value === 'string') map.set(fullKey, value);
    else if (typeof value === 'object') flattenInto(map, fullKey, value);
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Creates and configures an i18n instance.
 *
 * This is the main entry point for setting up translations. It assembles
 * four internal services — {@link createKeyTracker KeyTracker},
 * {@link createCacheManager CacheManager}, {@link createBundleLoader BundleLoader},
 * and {@link createLocaleManager LocaleManager} — into a single
 * {@link I18nInstance} with a unified API.
 *
 * Translation loading uses bundles:
 * - **Named dictionaries** — one HTTP request per dictionary name
 *   (`/__i18n/{locale}/_dict/{name}.json`), loaded in declaration order.
 * - **Scope bundles** — one HTTP request per page scope
 *   (`/__i18n/{locale}/{scope}.json`).
 *
 * The dev plugin (`i18nDevPlugin`) serves these by combining individual
 * namespace JSON files on the fly.
 *
 * @param config - The i18n configuration
 * @returns A configured {@link I18nInstance}
 *
 * @example
 * ```ts
 * const i18n = createI18n({
 *   locale: 'en',
 *   defaultLocale: 'en',
 *   supportedLocales: ['en', 'bg'],
 *   localesDir: '/locales',
 *   dictionaries: {
 *     global: { keys: ['shared', 'global', 'actions'] },
 *     admin: { keys: ['admin'] },
 *   },
 * });
 * ```
 */
export function createI18n(config: I18nConfig): I18nInstance {
  // -- Config validation ------------------------------------------------------

  for (const field of ['locale', 'defaultLocale'] as const) {
    if (!config[field] || typeof config[field] !== 'string') {
      throw new Error(`vite-bundled-i18n: ${field} must be a non-empty string`);
    }
  }
  if (!Array.isArray(config.supportedLocales) || config.supportedLocales.length === 0) {
    throw new Error('vite-bundled-i18n: supportedLocales must be a non-empty array');
  }
  if (!config.supportedLocales.includes(config.defaultLocale)) {
    throw new Error(
      `vite-bundled-i18n: defaultLocale "${config.defaultLocale}" must be included in supportedLocales`,
    );
  }

  const frozenConfig = Object.freeze({ ...config });
  const i18nBase = resolveI18nBase(config);
  const devNamespaceMode = shouldUseDevNamespaceScopeBundles(config);

  // -- Compiled runtime setup -------------------------------------------------

  // Derive manifest URL. Resolution order:
  // 1. resolveUrl callback (if provided)
  // 2. explicit compiled.manifestUrl
  // 3. derived from publicBase
  // 4. build-injected __VITE_I18N_COMPILED_MANIFEST__
  const compiledManifestUrl = config.resolveUrl
    ? config.resolveUrl(config.locale, 'manifest', 'manifest')
    : (config.compiled?.manifestUrl
      ?? (config.publicBase ? `${i18nBase}/compiled/manifest.js` : undefined)
      ?? getInjectedCompiledManifestUrl()
      ?? undefined);
  const useCompiledRuntime = shouldUseCompiledRuntime(config, compiledManifestUrl);
  let compiledRuntimeActive = useCompiledRuntime;

  let compiledManifestPromise: Promise<CompiledManifestModule | null> | undefined;
  const compiledLocaleMaps = new Map<string, CompiledTranslationMap>();

  function getCompiledLocaleMap(locale: string): CompiledTranslationMap {
    let map = compiledLocaleMaps.get(locale);
    if (!map) compiledLocaleMaps.set(locale, map = new Map());
    return map;
  }

  async function getCompiledManifest(): Promise<CompiledManifestModule | null> {
    const loadManifest = config.compiled?.loadManifest;
    if (!compiledManifestUrl && !loadManifest) return null;
    return compiledManifestPromise ??= (loadManifest ? loadManifest() : loadCompiledManifest(compiledManifestUrl!))
      .catch((error) => {
        compiledRuntimeActive = false;
        console.warn(
          `vite-bundled-i18n: Failed to load compiled manifest from "${compiledManifestUrl}". Falling back to JSON bundles.`,
          error,
        );
        return null;
      });
  }

  /** Returns `false` when the module is missing or broken, so JSON is used instead. */
  async function loadCompiledModule(
    locale: string,
    name: string,
    loader: (() => Promise<{ default: CompiledTranslationMap }>) | undefined,
    applyAfter?: Promise<void>,
  ): Promise<boolean> {
    if (!loader) return false;

    let module: { default: CompiledTranslationMap };
    try {
      module = await loader();
    } catch (error) {
      console.warn(
        `vite-bundled-i18n: Failed to load compiled translations for "${name}" (${locale}). Falling back to the JSON bundle.`,
        error,
      );
      return false;
    }
    if (applyAfter) await applyAfter;

    const localeMap = getCompiledLocaleMap(locale);
    for (const [key, value] of module.default) localeMap.set(key, value);
    return true;
  }

  // -- Create services --------------------------------------------------------

  // Written out here, not behind a helper: production builds replace the flag
  // with `false` and drop the tracker with everything it needs.
  const keyTracker = (typeof __VITE_I18N_DEV__ !== 'undefined' ? __VITE_I18N_DEV__ : isDevRuntime())
    ? createKeyTracker(true)
    : undefined;
  const gate = createReadinessGate();

  /** Shared with the React and Vue adapters, see `translation-subscription.ts`. */
  const source: LookupSource = { users: new Set() };

  const storeCache = createCacheManager(frozenConfig, {
    users: source.users,
    getLocale: () => localeManager.getLocale(),
  });

  // Compiled lookups only read the flat maps. Mirror everything that reaches
  // the JSON store (server hydration, `addResources`, bundles without a
  // compiled module) so it resolves in compiled mode too.
  const cache: CacheManager = useCompiledRuntime
    ? {
        ...storeCache,
        addResources(locale, namespace, data, options) {
          flattenInto(getCompiledLocaleMap(locale), namespace, data);
          storeCache.addResources(locale, namespace, data, options);
        },
      }
    : storeCache;

  // Build a compiled loader bridge that the BundleLoader can use
  // to try compiled modules before falling back to fetch.
  const compiledLoader: CompiledLoader | undefined = useCompiledRuntime
    ? {
        async loadDictionary(locale, name, applyAfter) {
          const manifest = await getCompiledManifest();
          return loadCompiledModule(locale, name, manifest?.dictionaries?.[name]?.[locale], applyAfter);
        },
        async loadScope(locale, scope) {
          const manifest = await getCompiledManifest();
          return loadCompiledModule(locale, scope, manifest?.scopes?.[scope]?.[locale]);
        },
      }
    : undefined;

  const runtimeCache = config.cache?.runtime;
  const pinDictionaries = runtimeCache !== 'none'
    && ((runtimeCache as RuntimeCacheConfig | undefined)?.pinDictionaries ?? true);

  const loader = createBundleLoader(frozenConfig, cache, i18nBase, {
    devNamespaceMode,
    compiledLoader,
    onFetchError() {
      console.error(
        'vite-bundled-i18n: Cannot load translations. ' +
        'Ensure __i18n assets are accessible at the configured base path. ' +
        'Are you running the Vite dev server, or have you built with the i18n plugin?'
      );
    },
    pinDictionaries,
  });

  const localeManager = createLocaleManager(config.locale, loader, cache);

  // -- Translate / hasKey (orchestrator owns these) ---------------------------

  /** The translation in one locale, from the compiled map or the JSON cache. */
  function find(
    locale: string,
    key: string,
    params?: Record<string, unknown>,
  ): string | undefined {
    if (compiledRuntimeActive) {
      return compiledTryTranslateFromMap(getCompiledLocaleMap(locale), key, params);
    }
    const subkey = extractSubkey(key);
    const data = subkey ? cache.getResource(locale, inferNamespace(key)) : undefined;
    const value = data && resolveKey(data, subkey);
    return value === undefined ? undefined : interpolate(value, params);
  }

  /** The translation in the default locale, unless that was the one tried first. */
  function findInDefault(
    locale: string,
    key: string,
    params?: Record<string, unknown>,
  ): string | undefined {
    return locale === config.defaultLocale ? undefined : find(config.defaultLocale, key, params);
  }

  /**
   * Resolves a fully qualified key: requested locale, default locale, fallback
   * string, and the key itself when there is nothing else.
   * Records the resolution in the key tracker for dev diagnostics.
   */
  function translate(
    locale: string,
    key: string,
    params?: Record<string, unknown>,
    fallback?: string,
  ): string {
    source.observe?.(locale, key);

    const own = find(locale, key, params);
    const translated = own ?? findInDefault(locale, key, params);
    const value = translated ?? (fallback === undefined ? undefined : interpolate(fallback, params));

    if (keyTracker) {
      if (value !== undefined) {
        const resolvedFrom = translated === undefined
          ? 'fallback-string'
          : own === undefined ? 'fallback-locale' : 'primary';
        keyTracker.recordUsage(key, inferNamespace(key), locale, resolvedFrom);
      } else if (!compiledRuntimeActive && !extractSubkey(key)) {
        // Only a namespace, which is not a key that could be missing.
        keyTracker.recordUsage(key, inferNamespace(key), locale, 'fallback-string');
      } else {
        keyTracker.recordMissing(key, inferNamespace(key), locale);
      }
    }
    return value ?? key;
  }

  function tryTranslate(
    locale: string,
    key: string,
    params?: Record<string, unknown>,
  ): string | undefined {
    source.observe?.(locale, key);
    return find(locale, key, params) ?? findInDefault(locale, key, params);
  }

  function hasKey(locale: string, key: string): boolean {
    source.observe?.(locale, key);
    return find(locale, key) !== undefined;
  }

  // -- Compiled-runtime overlays for getResource / getLoadedNamespaces --------

  function getResource(locale: string, namespace: string): NestedTranslations | undefined {
    if (!compiledRuntimeActive) return cache.getResource(locale, namespace);

    const prefix = `${namespace}.`;
    let nested: NestedTranslations | undefined;
    for (const [key, value] of compiledLocaleMaps.get(locale) ?? []) {
      if (!key.startsWith(prefix)) continue;
      const path = key.slice(prefix.length).split('.');
      const leaf = path.pop()!;
      let current: NestedTranslations = nested ??= {};
      for (const part of path) {
        if (!current[part] || typeof current[part] === 'string') current[part] = {};
        current = current[part];
      }
      current[leaf] = value;
    }
    return nested;
  }

  function getLoadedNamespaces(locale: string): string[] {
    if (!compiledRuntimeActive) return cache.getLoadedNamespaces(locale);
    return [...new Set(Array.from(compiledLocaleMaps.get(locale)?.keys() ?? [], inferNamespace))];
  }

  function isNamespaceLoaded(locale: string, namespace: string): boolean {
    return compiledRuntimeActive
      ? getLoadedNamespaces(locale).includes(namespace)
      : cache.isNamespaceLoaded(locale, namespace);
  }

  function getCacheStats() {
    const stats = cache.getCacheStats();
    if (!compiledRuntimeActive) return stats;

    const entries = [...compiledLocaleMaps.values()].flatMap((map) => [...map]);
    return {
      ...stats,
      totalLocales: compiledLocaleMaps.size,
      totalNamespaces: new Set(entries.map(([key]) => inferNamespace(key))).size,
      approxTotalBytes: entries.reduce((sum, [key, value]) => sum + key.length + value.length, 0),
      pinnedNamespaces: 0,
    };
  }

  // -- Unload with compiled-map cleanup --------------------------------------

  function unloadLocale(locale: string): void {
    if (compiledRuntimeActive) compiledLocaleMaps.delete(locale);
    cache.unloadLocale(locale);
    keyTracker?.bumpEpoch();
  }

  function unloadNamespace(locale: string, namespace: string): void {
    if (compiledRuntimeActive) {
      const localeMap = compiledLocaleMaps.get(locale);
      for (const key of localeMap?.keys() ?? []) {
        if (key === namespace || key.startsWith(`${namespace}.`)) localeMap!.delete(key);
      }
    }
    cache.unloadNamespace(locale, namespace);
    keyTracker?.bumpEpoch();
  }

  // -- changeLocale ----------------------------------------------------------

  async function changeLocale(locale: string): Promise<void> {
    keyTracker?.bumpEpoch();
    await localeManager.changeLocale(locale);
    // Components have the new language by now, so the old one can go.
    if (source.users.size > 0) cache.evictUnused(localeManager.getLocale());
  }

  // -- Public addResources with eviction ------------------------------------

  function addResources(
    locale: string,
    namespace: string,
    data: NestedTranslations,
  ): void {
    cache.addResources(locale, namespace, data);
    cache.evictUnused(localeManager.getLocale());
  }

  // -- Dictionary namespace helpers ------------------------------------------

  function getDictionaryNamespaces(): string[] {
    return [...new Set(Object.values(config.dictionaries ?? {}).flatMap((dict) => [
      ...(dict.keys ?? []),
      ...(dict.include ?? []).map((pattern) => inferNamespace(pattern).replace(/\*$/, '')),
    ]))];
  }

  // -- Dev updates -----------------------------------------------------------

  // Written out here, not behind a helper: consumers' production builds
  // replace these conditions with constants and drop the whole branch.
  if (
    (import.meta as ImportMeta & { hot?: HmrClient }).hot
    || (typeof process !== 'undefined' && process.env?.NODE_ENV === 'test')
  ) {
    const onDevUpdate = createDevUpdateHandler(cache, () => {
      const stagingCache = createCacheManager({ dictionaries: config.dictionaries });
      return {
        cache: stagingCache,
        loader: createBundleLoader(frozenConfig, stagingCache, i18nBase, { devNamespaceMode, pinDictionaries }),
      };
    }, () => localeManager.getLocale());

    getHmrClient()?.on?.(I18N_DEV_UPDATE_EVENT, onDevUpdate);
    // Test-environment fallback: CustomEvent on window for HMR simulation
    if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'test' && typeof window !== 'undefined') {
      window.addEventListener(I18N_DEV_UPDATE_EVENT, (event) => {
        onDevUpdate((event as CustomEvent<I18nDevUpdatePayload | undefined>).detail);
      });
    }
  }

  // -- Return I18nInstance ----------------------------------------------------

  const instance: I18nInstance = {
    config: frozenConfig,
    translate,
    tryTranslate,
    hasKey,
    loadNamespaces: loader.loadNamespaces,
    loadDictionary: (locale, name) => loader.loadDictionary(locale, name),
    loadAllDictionaries: (locale) => loader.loadAllDictionaries(locale),
    loadScope: (locale, scope, options) => {
      // By default every scope load registers with the gate so UI adapters
      // can present a unified "i18n is loading" signal without each
      // consumer maintaining its own counter. Callers that have their own
      // orchestration can opt out per-call with { trackReadiness: false }.
      if (options?.trackReadiness === false) {
        return loader.loadScope(locale, scope);
      }
      const release = gate.register();
      return loader.loadScope(locale, scope).finally(release);
    },
    addResources,
    markScopeLoaded: (locale, scope) => cache.markScopeLoaded(locale, scope),
    markDictionaryLoaded: cache.markDictionaryLoaded,
    getResource,
    getLoadedNamespaces,
    getLoadedScopes: cache.getLoadedScopes,
    getLoadedDictionaries: cache.getLoadedDictionaries,
    isNamespaceLoaded,
    isScopeLoaded: cache.isScopeLoaded,
    getCacheStats,
    unloadLocale,
    unloadNamespace,
    evictUnused: () => cache.evictUnused(localeManager.getLocale()),
    getDictionaryNamespaces,
    getDictionaryNames: () => Object.keys(config.dictionaries ?? {}),
    getLocale: localeManager.getLocale,
    changeLocale,
    onLocaleChange: localeManager.onLocaleChange,
    onResourcesChange: cache.onResourcesChange,
    getKeyUsage: () => keyTracker?.getKeyUsage() ?? [],
    getKeyUsageEpoch: () => keyTracker?.getEpoch() ?? 0,
    resetKeyUsage: () => keyTracker?.reset(),
    getResidentKeyCount: cache.getResidentKeyCount,
    addLoadingScope: (scope) => keyTracker?.addLoadingScope(scope),
    removeLoadingScope: (scope) => keyTracker?.removeLoadingScope(scope),
    setActiveScope: (scope) => keyTracker?.setActiveScope(scope),
    gate,
  };

  registerLookupSource(instance, source);

  return instance;
}
