import type { I18nDevUpdatePayload } from './runtime-env';
import type { BundleLoader } from './services/bundle-loader';
import type { CacheManager } from './services/cache-manager';

/** An empty cache with a loader that fills it. */
export interface StagingArea {
  cache: CacheManager;
  loader: BundleLoader;
}

/**
 * Create the function to call when the dev server reports that translations
 * changed. It loads them again without a reload of the page.
 *
 * @param cache - The cache whose contents are replaced.
 * @param createStagingArea - Where a reload collects the new translations
 *   before it touches `cache`.
 * @param getLocale - The active locale, which is protected from eviction.
 */
export function createDevUpdateHandler(
  cache: CacheManager,
  createStagingArea: () => StagingArea,
  getLocale: () => string,
): (payload?: I18nDevUpdatePayload) => void {
  const latestReloads = new Map<string, number>();

  /**
   * Fetch everything that is loaded for a locale again.
   *
   * The current translations stay in use until the new ones have arrived, and
   * the swap emits a single change event. When something can't be loaded, the
   * rest is still applied, nothing is removed, and the promise rejects. When
   * calls overlap, the last one wins.
   */
  async function reload(locale: string): Promise<void> {
    const dictionaries = cache.getLoadedDictionaries(locale);
    const scopes = cache.getLoadedScopes(locale);
    if (dictionaries.length === 0 && scopes.length === 0) return;

    const request = (latestReloads.get(locale) ?? 0) + 1;
    latestReloads.set(locale, request);

    const staging = createStagingArea();
    const results = await Promise.allSettled([
      staging.loader.loadAllDictionaries(locale, dictionaries),
      ...scopes.map((scope) => staging.loader.loadScope(locale, scope)),
    ]);
    if (latestReloads.get(locale) !== request) return;

    const failure = results.find((result) => result.status === 'rejected');
    const loadedMeanwhile = cache.getLoadedScopes(locale).length > scopes.length
      || cache.getLoadedDictionaries(locale).length > dictionaries.length;

    cache.suppressEvents();
    try {
      // Without the full picture, a key that didn't come back may still exist.
      if (!failure && !loadedMeanwhile) removeLoadedNamespaces(locale);

      for (const entry of staging.cache.getStore().getEntries()) {
        cache.addResources(locale, entry.namespace, entry.data, {
          source: entry.source,
          pinned: entry.pinned,
        });
      }
      // Failed ones too: their data is still here, and the next reload has to
      // ask for them again.
      for (const dictionary of dictionaries) cache.markDictionaryLoaded(locale, dictionary);
      for (const scope of scopes) cache.markScopeLoaded(locale, scope, true);
      cache.evictUnused(getLocale());
      cache.notifyResourcesChange();
    } finally {
      cache.resumeEvents();
    }

    if (failure) throw failure.reason;
  }

  /** Remove what bundles brought in, but not what the app added itself. */
  function removeLoadedNamespaces(locale: string): void {
    for (const entry of cache.getStore().getEntries()) {
      if (entry.locale === locale && entry.source !== 'manual') {
        cache.unloadNamespace(locale, entry.namespace);
      }
    }
  }

  return (payload) => {
    const affected = payload?.locales;
    // Not only the active locale: missing texts come from the default one,
    // and a locale used earlier is not fetched again when switching back.
    const loaded = new Set(cache.getStore().getEntries().map((entry) => entry.locale));
    for (const locale of loaded) {
      if (affected && affected.length > 0 && !affected.includes(locale)) continue;
      reload(locale).catch((error: unknown) => {
        console.warn(
          `vite-bundled-i18n: could not reload all "${locale}" translations after an edit, so some texts may be outdated.`
          + ` ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  };
}
