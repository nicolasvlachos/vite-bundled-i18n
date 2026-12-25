import type { BundleLoader } from './bundle-loader';
import type { CacheManager } from './cache-manager';

// ---------------------------------------------------------------------------
// Types / interfaces
// ---------------------------------------------------------------------------

/**
 * Manages the active locale and orchestrates locale changes (loading all
 * required bundles for the new locale).
 */
export interface LocaleManager {
  /**
   * Return the currently active locale code.
   *
   * @returns The active locale string.
   */
  getLocale(): string;

  /**
   * Switch the active locale.
   *
   * Loads all dictionaries for the new locale, then reloads every scope that
   * was previously loaded under the old locale. Listeners are notified after
   * all resources are ready.
   *
   * If the requested locale is already active, this only cancels a switch
   * that is still loading. When calls overlap, the last one wins: an earlier
   * call still resolves, but no longer changes the locale.
   *
   * @param locale - The locale code to switch to.
   */
  changeLocale(locale: string): Promise<void>;

  /**
   * Subscribe to locale-change events.
   *
   * @param callback - Invoked with the new locale code after every change.
   * @returns A function that removes the listener.
   */
  onLocaleChange(callback: (locale: string) => void): () => void;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a new {@link LocaleManager} instance.
 *
 * The manager tracks the active locale and orchestrates locale switches by
 * loading all required bundles through the {@link BundleLoader}.
 *
 * @param initialLocale - The locale code to start with.
 * @param loader - The bundle loader used to fetch dictionaries and scopes.
 * @param cache - The cache manager used to query loaded resources.
 * @returns A configured {@link LocaleManager}.
 */
export function createLocaleManager(
  initialLocale: string,
  loader: BundleLoader,
  cache: CacheManager,
): LocaleManager {
  let currentLocale = initialLocale;
  let latestRequest = 0;
  const localeListeners = new Set<(locale: string) => void>();

  function getLocale(): string {
    return currentLocale;
  }

  async function changeLocale(locale: string): Promise<void> {
    const request = ++latestRequest;
    if (locale === currentLocale) return;

    // Load all dictionaries for the new locale
    await loader.loadAllDictionaries(locale);

    // Reload previously loaded scopes for the new locale.
    // Individual scope failures are caught so one broken scope doesn't
    // block the entire locale switch.
    const previousScopes = cache.getLoadedScopes(currentLocale);
    if (previousScopes.length > 0) {
      await Promise.allSettled(
        previousScopes.map((scope) => loader.loadScope(locale, scope)),
      );
    }

    if (request !== latestRequest) return;

    currentLocale = locale;
    for (const listener of localeListeners) {
      listener(locale);
    }
  }

  function onLocaleChange(callback: (locale: string) => void): () => void {
    localeListeners.add(callback);
    return () => {
      localeListeners.delete(callback);
    };
  }

  return {
    getLocale,
    changeLocale,
    onLocaleChange,
  };
}
