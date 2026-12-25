import { useEffect, useState, useMemo, type ReactNode } from 'react';
import { I18nContext } from './context';
import { setGlobalInstance } from '../core/t';
import { hydrate, takeServerData } from '../core/server-data';
import { addUser } from '../core/translation-subscription';
import type { I18nInstance, NestedTranslations } from '../core/types';

/**
 * Props for the {@link I18nProvider} component.
 */
export interface I18nProviderProps {
  /** The i18n instance returned by `createI18n()`. */
  instance: I18nInstance;
  /** Child components that will have access to translations. */
  children: ReactNode;
  /**
   * Pre-loaded translations from SSR. When provided, the provider adds these
   * resources to the store immediately and skips dictionary fetching.
   */
  serverResources?: Record<string, NestedTranslations>;
  /** Scope ids that were already loaded on the server. */
  serverScopes?: string[];
  /** Dictionary names that were already loaded on the server. */
  serverDictionaries?: string[];
  /**
   * Rendered while dictionaries are loading on init. Default: renders children
   * immediately (dictionaries load in background).
   * Set to `null` for blank screen, or `<Spinner />` for a loading indicator.
   * Once dictionaries are loaded, this is never shown again.
   */
  fallback?: ReactNode;
  /**
   * Scopes to eagerly preload on mount (alongside dictionaries).
   * Use for small apps where you want all translations available immediately,
   * or to prefetch scopes for pages the user is likely to visit.
   */
  preloadScopes?: string[];
  /**
   * If true, render children before dictionaries finish loading.
   * Dictionary keys will return fallback strings until loaded.
   * Default: false (children wait for dictionaries).
   */
  eager?: boolean;
}

/**
 * React context provider for translations.
 *
 * On mount, it sets the global i18n instance and loads all dictionary
 * bundles (one HTTP request per named dictionary, in declaration order).
 * Shows children when dictionaries finish loading. Components that call
 * `useI18n` update on their own when their translations or the locale change.
 *
 * @example
 * ```tsx
 * import { createI18n } from 'vite-bundled-i18n';
 * import { I18nProvider } from 'vite-bundled-i18n/react';
 *
 * const i18n = createI18n({ ... });
 *
 * function App() {
 *   return (
 *     <I18nProvider instance={i18n}>
 *       <Router />
 *     </I18nProvider>
 *   );
 * }
 * ```
 */
export function I18nProvider({
  instance,
  children,
  serverResources,
  serverScopes,
  serverDictionaries,
  fallback,
  preloadScopes,
  eager,
}: I18nProviderProps) {
  // Hydrate from SSR data synchronously (before first render)
  useState(() => {
    const serverData = serverResources
      ? {
          locale: instance.getLocale(),
          resources: serverResources,
          scopes: serverScopes,
          dictionaries: serverDictionaries,
        }
      : takeServerData();
    if (serverData) hydrate(instance, serverData);
  });

  // Track whether dictionaries have been loaded (Phase 1)
  const [dictsReady, setDictsReady] = useState(() => {
    return areDictionariesReady(instance);
  });

  useEffect(() => {
    setGlobalInstance(instance);

    const updateDictsReady = () => setDictsReady(areDictionariesReady(instance));
    const stops = [
      instance.onLocaleChange(updateDictsReady),
      instance.onResourcesChange(updateDictsReady),
      // Dictionaries are needed as soon as this is mounted, also while no
      // component is, because they are still loading.
      addUser(instance, (report) => report(instance.getLocale(), '')),
    ];

    const locale = instance.getLocale();
    const promises: Promise<void>[] = [];

    // Phase 1: Load dictionaries when they're not already available.
    if (!dictsReady) promises.push(instance.loadAllDictionaries(locale));

    // Eagerly preload scopes (runs regardless of dict state)
    for (const scope of preloadScopes ?? []) {
      if (!instance.isScopeLoaded(locale, scope)) {
        promises.push(instance.loadScope(locale, scope));
      }
    }

    if (promises.length > 0) {
      Promise.all(promises).then(updateDictsReady, updateDictsReady);
    }

    return () => stops.forEach((stop) => stop());
  }, [dictsReady, instance, preloadScopes]);

  const contextValue = useMemo(
    () => ({ instance, dictsReady }),
    [dictsReady, instance],
  );

  // Gate rendering until dictionaries are ready (unless eager mode)
  const showChildren = eager || dictsReady;

  return (
    <I18nContext.Provider value={contextValue}>
      {showChildren ? children : fallback}
    </I18nContext.Provider>
  );
}

function areDictionariesReady(instance: I18nInstance): boolean {
  const locale = instance.getLocale();
  const loaded = instance.getLoadedDictionaries(locale);
  if (instance.getDictionaryNames().every((name) => loaded.includes(name))) return true;

  // Server data can bring the texts without saying which dictionaries they are.
  const namespaces = instance.getDictionaryNamespaces();
  return namespaces.length > 0
    && namespaces.every((namespace) => instance.isNamespaceLoaded(locale, namespace));
}
