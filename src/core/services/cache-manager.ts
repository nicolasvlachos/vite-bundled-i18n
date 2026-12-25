import type {
  CacheStats,
  DictionaryConfig,
  NestedTranslations,
  RuntimeCacheConfig,
} from '../types';
import { createStore, type ResourceStore } from '../store';
import { extractSubkey, getPath, inferNamespace } from '../resolver';
import type { LookupSource } from '../translation-subscription';

// ---------------------------------------------------------------------------
// Types / interfaces
// ---------------------------------------------------------------------------

/** Subset of the full i18n config needed by the cache manager. */
export interface CacheManagerConfig {
  /** Dictionary definitions used for load-marker bookkeeping. */
  dictionaries?: Record<string, DictionaryConfig>;
  /** Cache / eviction settings. */
  cache?: { runtime?: 'memory' | 'none' | RuntimeCacheConfig };
}

/**
 * Manages the in-memory translation cache, including load-state tracking,
 * LRU eviction, residency queries, and resource-change event dispatch.
 *
 * Wraps a {@link ResourceStore} and adds scope/dictionary bookkeeping that
 * the raw store does not provide.
 */
export interface CacheManager {
  /**
   * Add translation data to the store for a locale and namespace.
   *
   * @param locale - Target locale code.
   * @param namespace - Target namespace.
   * @param data - Nested translations to merge into the store.
   * @param options - Optional source tag and pinning flag.
   */
  addResources(
    locale: string,
    namespace: string,
    data: NestedTranslations,
    options?: { source?: 'dictionary' | 'scope' | 'manual'; pinned?: boolean },
  ): void;

  /**
   * Retrieve translation data for a locale and namespace.
   *
   * @param locale - Target locale code.
   * @param namespace - Target namespace.
   * @returns The stored translations, or `undefined` if not loaded.
   */
  getResource(locale: string, namespace: string): NestedTranslations | undefined;

  /**
   * Check whether a namespace has data in the store for a locale.
   *
   * @param locale - Target locale code.
   * @param namespace - Namespace to check.
   * @returns `true` when the namespace contains data.
   */
  isNamespaceLoaded(locale: string, namespace: string): boolean;

  /**
   * Check whether a scope is considered loaded for a locale.
   *
   * In dev namespace mode, a scope is loaded when its root namespace is loaded.
   * Otherwise, the scope must have been explicitly marked and either contain
   * stored data or have been marked as intentionally empty.
   *
   * @param locale - Target locale code.
   * @param scope - Scope identifier (e.g. `"products"` or `"products.show"`).
   * @returns `true` when the scope is loaded.
   */
  isScopeLoaded(locale: string, scope: string): boolean;

  /**
   * Check whether a named dictionary has been loaded for a locale.
   *
   * @param locale - Target locale code.
   * @param name - Dictionary name.
   * @returns `true` when the dictionary has been marked as loaded.
   */
  isDictionaryLoaded(locale: string, name: string): boolean;

  /**
   * Mark a scope as loaded for a locale.
   *
   * When `allowEmpty` is `true` and the scope has no stored data, it will be
   * tracked in the empty-loaded set so that {@link isScopeLoaded} still returns
   * `true`.
   *
   * @param locale - Target locale code.
   * @param scope - Scope identifier.
   * @param allowEmpty - Whether to accept scopes that resolved to no data.
   */
  markScopeLoaded(locale: string, scope: string, allowEmpty?: boolean): void;

  /**
   * Mark a named dictionary as loaded for a locale.
   *
   * @param locale - Target locale code.
   * @param name - Dictionary name.
   */
  markDictionaryLoaded(locale: string, name: string): void;

  /**
   * Return the namespace names that have data in the store for a locale.
   *
   * @param locale - Target locale code.
   * @returns Sorted array of namespace names.
   */
  getLoadedNamespaces(locale: string): string[];

  /**
   * Return the scope identifiers that are currently loaded for a locale.
   *
   * @param locale - Target locale code.
   * @returns Sorted array of scope identifiers.
   */
  getLoadedScopes(locale: string): string[];

  /**
   * Return the dictionary names that are currently loaded for a locale.
   *
   * @param locale - Target locale code.
   * @returns Sorted array of dictionary names.
   */
  getLoadedDictionaries(locale: string): string[];

  /**
   * Return cache statistics for the runtime store.
   *
   * @returns Aggregated {@link CacheStats}.
   */
  getCacheStats(): CacheStats;

  /**
   * Count the number of leaf (string) translation keys currently stored
   * for a locale across all namespaces.
   *
   * @param locale - Target locale code.
   * @returns Total number of leaf keys.
   */
  getResidentKeyCount(locale: string): number;

  /**
   * Remove all data and load markers for a locale.
   *
   * @param locale - Locale to unload.
   */
  unloadLocale(locale: string): void;

  /**
   * Remove a single namespace and its related load markers for a locale.
   *
   * @param locale - Target locale code.
   * @param namespace - Namespace to remove.
   */
  unloadNamespace(locale: string, namespace: string): void;

  /**
   * Run LRU eviction against the configured constraints.
   *
   * Pinned namespaces, the current locale and whatever is on screen are
   * protected from eviction. Memory can stay above the limits because of that:
   * evicting what a page needs only makes it load the same thing again.
   *
   * @param currentLocale - The active locale, which is protected from locale-level eviction.
   */
  evictUnused(currentLocale: string): void;

  /**
   * Subscribe to resource-change events. Returns an unsubscribe function.
   *
   * @param callback - Listener invoked after resources change.
   * @returns A function that removes the listener.
   */
  onResourcesChange(callback: () => void): () => void;

  /**
   * Emit a resource-change event for data that lives outside the store, such
   * as compiled modules. Honors {@link suppressEvents}.
   */
  notifyResourcesChange(): void;

  /**
   * Suppress resource-change events. Calls nest: each `suppressEvents` must
   * be balanced by a {@link resumeEvents} call.
   */
  suppressEvents(): void;

  /**
   * Resume resource-change events after a previous {@link suppressEvents}.
   * When the suppression count reaches zero, a single change event is emitted.
   */
  resumeEvents(): void;

  /**
   * Return the underlying {@link ResourceStore}.
   *
   * @returns The wrapped resource store.
   */
  getStore(): ResourceStore;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Separator used in scope/dictionary composite keys. */
const KEY_SEP = ':';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Build a composite key for scope/dictionary tracking. */
function compositeKey(locale: string, id: string): string {
  return `${locale}${KEY_SEP}${id}`;
}

/** The scopes or dictionaries that are tracked for a locale. */
function idsOf(keys: Iterable<string>, locale: string): string[] {
  const prefix = compositeKey(locale, '');
  return [...keys].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/** Check whether a dictionary config references a given namespace. */
function dictionaryTouchesNamespace(
  dict: DictionaryConfig,
  namespace: string,
): boolean {
  return (dict.keys ?? []).includes(namespace) || (dict.include ?? []).some((pattern) => (
    // `cart`, `cart.*` and `cart.show.*`, but not `cartoon`.
    `${pattern}.`.startsWith(`${namespace}.`)
    // `car*`
    || (!pattern.includes('.') && pattern.endsWith('*') && namespace.startsWith(pattern.slice(0, -1)))
  ));
}

/**
 * Recursively count leaf (string) values in a nested translations object.
 *
 * Defensive: `data` may be `null`/`undefined` when a namespace entry is
 * registered but its payload is still being fetched, or when user JSON has
 * a nullable leaf. Every level short-circuits on null to keep the walk
 * total-function.
 */
function countLeaves(data: NestedTranslations | null | undefined): number {
  let count = 0;
  for (const value of Object.values(data ?? {})) {
    if (typeof value === 'string') count += 1;
    else if (typeof value === 'object' && !Array.isArray(value)) count += countLeaves(value);
  }
  return count;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a new {@link CacheManager} instance.
 *
 * The manager wraps a freshly created {@link ResourceStore} and layers on
 * scope/dictionary load-state tracking, LRU eviction, resident-key counting,
 * and resource-change event dispatch.
 *
 * @param config - Cache and dictionary configuration subset.
 * @param options - Optional flags.
 * @param options.devNamespaceMode - Reserved for backward compatibility.
 *   Pre-v0.7.1 this enabled "scope is loaded if its namespace is loaded"
 *   semantics for dev mode. With lean-bundle dev (the v0.6.1+ default)
 *   that inference is unsound — scopes sharing a namespace receive
 *   different tree-shaken slices — so the flag is now a no-op. Kept on
 *   the signature to avoid breaking any test harness that passes it.
 * @param options.users - What is mounted. Eviction leaves alone what they need.
 * @param options.getLocale - The locale on screen.
 * @returns A configured {@link CacheManager}.
 */
export function createCacheManager(
  config: CacheManagerConfig = {},
  options: {
    devNamespaceMode?: boolean;
    users?: LookupSource['users'];
    getLocale?: () => string;
  } = {},
): CacheManager {
  const store = createStore();

  /** Loaded scopes, and whether they count as loaded without any data. */
  const loadedScopes = new Map<string, boolean>();
  const loadedDicts = new Set<string>();

  const resourceListeners = new Set<() => void>();
  let suppressionDepth = 0;
  let pendingEmit = false;

  // -- Event helpers --------------------------------------------------------

  function emitResourcesChange(): void {
    if (suppressionDepth > 0) {
      pendingEmit = true;
      return;
    }
    for (const listener of resourceListeners) {
      listener();
    }
  }

  // -- Scope data helpers ---------------------------------------------------

  function scopeHasStoredData(locale: string, scope: string): boolean {
    const resource = store.getResource(locale, inferNamespace(scope));
    if (!resource) return false;

    const subkey = extractSubkey(scope);
    return subkey
      ? getPath(resource, subkey) !== undefined
      : Object.keys(resource).length > 0;
  }

  // -- Load-marker management -----------------------------------------------

  /** Forget what is loaded for a locale, or only what a namespace is part of. */
  function clearLoadMarkers(locale: string, namespace?: string): void {
    for (const scope of idsOf(loadedScopes.keys(), locale)) {
      if (namespace === undefined || inferNamespace(scope) === namespace) {
        loadedScopes.delete(compositeKey(locale, scope));
      }
    }
    for (const name of idsOf(loadedDicts, locale)) {
      const dict = config.dictionaries?.[name];
      if (namespace === undefined || (dict && dictionaryTouchesNamespace(dict, namespace))) {
        loadedDicts.delete(compositeKey(locale, name));
      }
    }
  }

  // -- Public interface -----------------------------------------------------

  const manager: CacheManager = {
    addResources(locale, namespace, data, opts) {
      store.addResources(locale, namespace, data, { source: 'manual', ...opts });
      emitResourcesChange();
    },

    getResource: store.getResource,

    isNamespaceLoaded: store.hasNamespace,

    isScopeLoaded(locale, scope) {
      // NOTE (v0.7.1): the previous "if devNamespaceMode AND store has
      // the inferred namespace then return true" short-circuit was
      // removed. It dated to when dev shipped full namespaces; with
      // lean bundles (the v0.6.1+ default), namespace presence in the
      // store no longer implies that THIS specific scope's keys are
      // present — two scopes sharing a namespace get different tree-
      // shaken slices. The scope-keyed `loadedScopes` set is now the
      // single source of truth for "has this exact scope been loaded?"
      // — symmetric with how production scope-id bundles already work.
      const key = compositeKey(locale, scope);
      return loadedScopes.get(key) || (loadedScopes.has(key) && scopeHasStoredData(locale, scope));
    },

    isDictionaryLoaded(locale, name) {
      return loadedDicts.has(compositeKey(locale, name));
    },

    markScopeLoaded(locale, scope, allowEmpty = false) {
      // Look at the data first, also when `allowEmpty` is off: it counts as
      // using the namespace, which eviction goes by.
      loadedScopes.set(compositeKey(locale, scope), !scopeHasStoredData(locale, scope) && allowEmpty);
    },

    markDictionaryLoaded(locale, name) {
      loadedDicts.add(compositeKey(locale, name));
    },

    getLoadedNamespaces(locale) {
      return store
        .getEntries()
        .filter((e) => e.locale === locale)
        .map((e) => e.namespace);
    },

    getLoadedScopes(locale) {
      return idsOf(loadedScopes.keys(), locale)
        .filter((scope) => manager.isScopeLoaded(locale, scope))
        .sort();
    },

    getLoadedDictionaries(locale) {
      return idsOf(loadedDicts, locale).sort();
    },

    getCacheStats() {
      return {
        ...store.getStats(),
        loadedScopes: loadedScopes.size,
        loadedDictionaries: loadedDicts.size,
      };
    },

    getResidentKeyCount(locale) {
      return store.getEntries()
        .reduce((total, entry) => total + (entry.locale === locale ? countLeaves(entry.data) : 0), 0);
    },

    unloadLocale(locale) {
      store.removeLocale(locale);
      clearLoadMarkers(locale);
      emitResourcesChange();
    },

    unloadNamespace(locale, namespace) {
      store.removeNamespace(locale, namespace);
      clearLoadMarkers(locale, namespace);
      emitResourcesChange();
    },

    evictUnused(currentLocale) {
      // The shorthands 'memory' and 'none' have no limits.
      const limits = (config.cache?.runtime ?? {}) as RuntimeCacheConfig;
      if (limits.strategy === 'none' || limits.eviction !== 'lru') return;
      const { maxLocales = Infinity, maxNamespaces = Infinity, maxBytes = Infinity } = limits;

      // Least recently used first.
      const candidates = store.getEntries()
        .filter((entry) => !entry.pinned)
        .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

      const used = new Set<string>();
      for (const user of options.users ?? []) {
        user((locale, namespace) => {
          used.add(compositeKey(locale, namespace));
          // They are about to need the same in a language that is loading.
          if (locale === options.getLocale?.()) used.add(compositeKey(currentLocale, namespace));
        });
      }
      const isUsed = ({ locale, namespace }: { locale: string; namespace: string }) =>
        used.has(compositeKey(locale, namespace)) || (
          used.has(compositeKey(locale, ''))
          && Object.values(config.dictionaries ?? {}).some((dict) => dictionaryTouchesNamespace(dict, namespace))
        );

      for (const { locale } of candidates) {
        if (store.getStats().totalLocales <= maxLocales) break;
        if (
          locale === currentLocale
          || store.getEntries().some((entry) => entry.locale === locale && isUsed(entry))
        ) continue;
        store.removeLocale(locale);
        clearLoadMarkers(locale);
      }

      for (const entry of candidates) {
        const { totalNamespaces, approxTotalBytes } = store.getStats();
        if (totalNamespaces <= maxNamespaces && approxTotalBytes <= maxBytes) break;
        if (isUsed(entry)) continue;
        store.removeNamespace(entry.locale, entry.namespace);
        clearLoadMarkers(entry.locale, entry.namespace);
      }
    },

    onResourcesChange(callback) {
      resourceListeners.add(callback);
      return () => {
        resourceListeners.delete(callback);
      };
    },

    notifyResourcesChange: emitResourcesChange,

    suppressEvents() {
      suppressionDepth += 1;
    },

    resumeEvents() {
      if (suppressionDepth > 0) suppressionDepth -= 1;
      if (suppressionDepth === 0 && pendingEmit) {
        pendingEmit = false;
        emitResourcesChange();
      }
    },

    getStore() {
      return store;
    },
  };

  return manager;
}
