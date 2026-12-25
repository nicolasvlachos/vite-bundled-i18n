import type { DictionaryConfig, NestedTranslations } from '../types';
import type { CacheManager } from './cache-manager';
import {
  buildLoadPath,
  fetchJson,
} from '../fetcher';
import { resolveRequestInit } from '../createI18n';
import { inferNamespace } from '../resolver';

// ---------------------------------------------------------------------------
// Types / interfaces
// ---------------------------------------------------------------------------

/** Subset of the full i18n config needed by the bundle loader. */
export interface BundleLoaderConfig {
  /** Current active locale code. */
  locale: string;
  /** Fallback locale used when a key is missing in the active locale. */
  defaultLocale: string;
  /** Path to the directory containing locale folders (e.g., `'/locales'`). */
  localesDir: string;
  /** Named dictionary definitions. */
  dictionaries?: Record<string, DictionaryConfig>;
  /**
   * Custom options passed to every `fetch()` call made by the loader.
   * May be a static object or a (possibly async) factory function.
   */
  requestInit?: RequestInit | (() => RequestInit | Promise<RequestInit>);
  /**
   * Custom URL resolver for all translation fetches.
   *
   * @param locale - The locale being fetched.
   * @param type - The bundle type.
   * @param name - The resource name.
   * @returns The URL to fetch from.
   */
  resolveUrl?: (
    locale: string,
    type: 'dictionary' | 'scope' | 'namespace' | 'manifest',
    name: string,
  ) => string;
}

/**
 * Optional compiled-runtime loader that the orchestrator can provide.
 *
 * When the loader returns `true` for a given resource, the BundleLoader
 * skips the fetch path entirely.
 */
export interface CompiledLoader {
  /**
   * Attempt to load a compiled dictionary module.
   *
   * @param locale - Target locale code.
   * @param name - Dictionary name.
   * @param applyAfter - Resolves once every dictionary declared before this one
   *   has been applied. Wait for it before writing translations.
   * @returns `true` when the compiled module was loaded successfully.
   */
  loadDictionary(locale: string, name: string, applyAfter?: Promise<void>): Promise<boolean>;
  /**
   * Attempt to load a compiled scope module.
   *
   * @param locale - Target locale code.
   * @param scope - Scope identifier.
   * @returns `true` when the compiled module was loaded successfully.
   */
  loadScope(locale: string, scope: string): Promise<boolean>;
}

/**
 * Handles all translation fetch orchestration: dictionary loading, scope
 * loading, namespace loading, and request deduplication.
 */
export interface BundleLoader {
  /**
   * Load a single named dictionary bundle for a locale.
   *
   * Fetches `/{i18nBase}/{locale}/_dict/{name}.json` — one HTTP request
   * containing all namespaces for that dictionary. Deduplicates concurrent
   * calls for the same dictionary.
   * Rejects when the bundle can't be loaded.
   *
   * @param locale - Target locale code.
   * @param name - Dictionary name from the config.
   */
  loadDictionary(locale: string, name: string): Promise<void>;

  /**
   * Load all configured dictionaries for a locale.
   *
   * Each dictionary is one HTTP request. Requests run in parallel, but the
   * responses are applied in declaration order so that priority is respected.
   * When a dictionary fails, the others are still applied and the first
   * failure is rethrown.
   *
   * @param locale - Target locale code.
   * @param names - Load only these. Defaults to every configured dictionary.
   */
  loadAllDictionaries(locale: string, names?: string[]): Promise<void>;

  /**
   * Load a page/scope bundle for a locale.
   *
   * Fetches `/{i18nBase}/{locale}/{scope}.json` — one HTTP request
   * containing all namespaces needed by that page. In dev namespace mode,
   * the URL uses `/_scope/{namespace}` instead. Deduplicates concurrent calls.
   * Rejects when the bundle can't be loaded.
   *
   * @param locale - Target locale code.
   * @param scope - Scope identifier (e.g. `"products"` or `"products.show"`).
   */
  loadScope(locale: string, scope: string): Promise<void>;

  /**
   * Load namespace JSON files individually for a locale.
   *
   * Fetches each namespace from `{localesDir}/{locale}/{namespace}.json`.
   * Skips namespaces already present in the cache.
   * Rejects on the first namespace fetch failure.
   *
   * @param locale - Target locale code.
   * @param namespaces - Array of namespace names to load.
   */
  loadNamespaces(locale: string, namespaces: string[]): Promise<void>;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a new {@link BundleLoader} instance.
 *
 * The loader handles all translation fetch orchestration: dictionary loading,
 * scope loading, namespace loading, compiled-module delegation, and request
 * deduplication. It delegates cache storage to the provided {@link CacheManager}.
 *
 * @param config - Loader configuration subset (locale, dictionaries, etc.).
 * @param cache - The cache manager that stores loaded translations.
 * @param i18nBase - Base path for translation bundle URLs (e.g. `'/__i18n'`).
 * @param options - Optional flags and callbacks.
 * @param options.devNamespaceMode - When `true`, scope bundles use `/_scope/{namespace}` URLs.
 * @param options.compiledLoader - Optional compiled-runtime loader to try before fetching.
 * @param options.onFetchError - Called once on the first fetch failure.
 * @param options.pinDictionaries - Whether dictionary namespaces should be pinned in cache.
 * @returns A configured {@link BundleLoader}.
 */
export function createBundleLoader(
  config: BundleLoaderConfig,
  cache: CacheManager,
  i18nBase: string,
  options: {
    devNamespaceMode?: boolean;
    compiledLoader?: CompiledLoader;
    onFetchError?: () => void;
    pinDictionaries?: boolean;
  } = {},
): BundleLoader {
  const devNamespaceMode = options.devNamespaceMode ?? false;
  const pinDictionaries = options.pinDictionaries ?? true;

  /** Tracks whether the fetch-error callback has already been invoked. */
  let fetchErrorEmitted = false;

  /** In-flight loads, keyed by `{type}:{locale}:{name}`. */
  const inFlightLoads = new Map<string, Promise<void>>();

  // -- Internal helpers ------------------------------------------------------

  /**
   * Invoke the `onFetchError` callback at most once.
   */
  function handleFetchError(): void {
    if (!fetchErrorEmitted && options.onFetchError) {
      fetchErrorEmitted = true;
      options.onFetchError();
    }
  }

  /** Fetch a resource with the configured URL and request options. */
  async function fetchResource<T>(
    locale: string,
    type: 'dictionary' | 'scope' | 'namespace',
    name: string,
    base: string,
    file = name,
  ): Promise<T> {
    const init = await resolveRequestInit(config.requestInit);
    return fetchJson<T>(
      config.resolveUrl ? config.resolveUrl(locale, type, name) : buildLoadPath(base, locale, file),
      init,
      type === 'namespace' ? 'translations' : 'translation bundle',
    );
  }

  // -- Load methods ----------------------------------------------------------

  /**
   * Load a dictionary or scope: the compiled module if there is one, otherwise
   * the JSON bundle. Calls for one that is already loading share its promise.
   *
   * @param bundleName - Name of the JSON bundle.
   * @param applyAfter - Wait for this before translations are applied.
   */
  function loadBundle(
    type: 'dictionary' | 'scope',
    locale: string,
    name: string,
    bundleName: string,
    loadCompiled: (() => Promise<boolean>) | undefined,
    applyAfter?: Promise<void>,
  ): Promise<void> {
    const key = `${type}:${locale}:${name}`;
    const inFlight = inFlightLoads.get(key);
    if (inFlight) return inFlight;

    const load = (async () => {
      try {
        // A compiled module puts its translations in place by itself.
        const compiled = loadCompiled && await loadCompiled();
        const bundle = compiled
          ? {}
          : await fetchResource<Record<string, NestedTranslations>>(locale, type, name, i18nBase, bundleName);
        if (applyAfter) await applyAfter;

        // One change event for the whole bundle, once it counts as loaded.
        cache.suppressEvents();
        try {
          for (const [namespace, data] of Object.entries(bundle)) {
            cache.addResources(locale, namespace, data, {
              source: type,
              pinned: type === 'dictionary' && pinDictionaries,
            });
          }
          if (type === 'scope') cache.markScopeLoaded(locale, name, true);
          else cache.markDictionaryLoaded(locale, name);
          cache.notifyResourcesChange();
        } finally {
          cache.resumeEvents();
        }
        if (!compiled) cache.evictUnused(locale);
      } catch (error) {
        handleFetchError();
        throw error;
      }
    })().finally(() => {
      inFlightLoads.delete(key);
    });

    inFlightLoads.set(key, load);
    return load;
  }

  async function loadDictionary(
    locale: string,
    name: string,
    applyAfter?: Promise<void>,
  ): Promise<void> {
    if (!config.dictionaries?.[name] || cache.isDictionaryLoaded(locale, name)) return;

    const compiled = options.compiledLoader;
    return loadBundle(
      'dictionary',
      locale,
      name,
      `_dict/${name}`,
      compiled && (() => (applyAfter
        ? compiled.loadDictionary(locale, name, applyAfter)
        : compiled.loadDictionary(locale, name))),
      applyAfter,
    );
  }

  async function loadAllDictionaries(locale: string, names?: string[]): Promise<void> {
    if (!config.dictionaries) return;

    // Request everything at once, but let each dictionary apply only after the
    // ones declared before it (priority matters).
    const loads: Promise<void>[] = [];
    let previous: Promise<void> | undefined;
    for (const name of Object.keys(config.dictionaries)) {
      if (names && !names.includes(name)) continue;
      const load = loadDictionary(locale, name, previous);
      loads.push(load);
      previous = load.catch(() => {});
    }

    const results = await Promise.allSettled(loads);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async function loadScope(locale: string, scope: string): Promise<void> {
    if (cache.isScopeLoaded(locale, scope)) return;

    // NOTE (v0.7.1): the previous "if devNamespaceMode AND namespace
    // already loaded then mark scope loaded and return" optimization was
    // removed. It dated to when dev shipped full namespaces (pre-v0.6.1)
    // — back then, namespace-loaded-by-A genuinely meant the full
    // namespace was in the store, so scope B could reuse it. With
    // `bundling.dev.leanBundles: true` (the default since v0.6.1) the
    // dev plugin tree-shakes per scope: scope A's `_scope/{namespace}`
    // response only contains the slice A needed (cross-ns extras for A's
    // route), and scope B requesting the same namespace gets a DIFFERENT
    // tree-shaken slice (the union across all scopes sharing that primary
    // namespace, which includes B's keys). Short-circuiting on
    // namespace-loaded silently returned with B's keys missing from the
    // store. Now we always go through the fetch path; the existing
    // in-flight dedup + `loadedScopes` Set + the store's
    // deep-merge in `mergeTranslations` together produce correct
    // behavior with no measurable regression in the full-namespace case
    // (one extra HTTP fetch returning identical bytes that deep-merge
    // to a no-op).

    const compiled = options.compiledLoader;
    return loadBundle(
      'scope',
      locale,
      scope,
      devNamespaceMode ? `_scope/${inferNamespace(scope)}` : scope,
      compiled && (() => compiled.loadScope(locale, scope)),
    );
  }

  async function loadNamespaces(
    locale: string,
    namespaces: string[],
  ): Promise<void> {
    for (const ns of namespaces) {
      if (cache.isNamespaceLoaded(locale, ns)) continue;
      try {
        cache.addResources(
          locale,
          ns,
          await fetchResource<NestedTranslations>(locale, 'namespace', ns, config.localesDir),
        );
        cache.evictUnused(locale);
      } catch (error) {
        handleFetchError();
        throw error;
      }
    }
  }

  // -- Public interface ------------------------------------------------------

  return {
    loadDictionary,
    loadAllDictionaries,
    loadScope,
    loadNamespaces,
  };
}
