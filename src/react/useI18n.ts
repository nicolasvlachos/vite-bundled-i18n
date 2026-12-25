import { useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { I18nContext } from './context';
import { isDevRuntime } from '../core/runtime-env';
import { createTranslationSubscription } from '../core/translation-subscription';
import type { UseI18nResult, ValidScope } from '../core/types';

/**
 * React hook for accessing translations.
 *
 * Can be called with or without a scope:
 *
 * **Without scope** — accesses only dictionary translations (shared, global, etc.).
 * Use this in layout components, navigation, footers, and other app-wide UI.
 *
 * **With scope** — triggers loading of the scope bundle (one HTTP request for all
 * namespaces that page needs). Use this in route/page components.
 *
 * Keys are always fully qualified (e.g., `'products.show.title'`), regardless of scope.
 *
 * The component re-renders when the locale, `ready`, or a translation it looked
 * up changes. Loading a bundle it doesn't use leaves it alone.
 *
 * @param scope - Optional bundle identifier (e.g., `'products.show'`).
 *   Triggers loading of the scope bundle via `/__i18n/{locale}/{scope}.json`.
 * @returns An object with `t` (translation function), `ready` (loading state),
 *   and `locale` (current locale code)
 * @throws If called outside of an `I18nProvider`
 *
 * @example
 * ```tsx
 * // Dictionary-only access
 * const { t, ready } = useI18n();
 * t('shared.ok', 'OK');
 *
 * // Bundle + dictionary access
 * const { t, ready } = useI18n('products.show');
 * t('products.show.title', 'Product Details');
 * t('shared.ok', 'OK'); // dictionaries still work
 * ```
 */
export function useI18n(scope?: ValidScope): UseI18nResult {
  const ctx = useContext(I18nContext);

  if (!ctx) {
    throw new Error(
      'vite-bundled-i18n: useI18n() must be used within an <I18nProvider>. ' +
        'Wrap your app with <I18nProvider instance={...}>.',
    );
  }

  const { instance, dictsReady } = ctx;
  const subscription = useMemo(
    () => createTranslationSubscription(instance, scope),
    [instance, scope],
  );
  const { locale, scopeReady, translations } = useSyncExternalStore(
    subscription.subscribe,
    subscription.getSnapshot,
    subscription.getSnapshot,
  );

  /** The scope, while it still has to be loaded. */
  const pendingScope = scopeReady ? undefined : scope;

  // Load scope bundle if needed — one HTTP request per scope
  useEffect(() => {
    // Success reaches this component through the subscription. The loader has
    // already reported a failure, and `ready` stays false.
    if (pendingScope) instance.loadScope(locale, pendingScope).catch(() => {});
  }, [pendingScope, locale, instance]);

  // Suppress missing-key warnings for this scope while it's loading.
  // addLoadingScope is idempotent (Set.add) and safe to call during render —
  // this ensures t() calls in useMemo during the same render cycle are covered.
  // The cleanup runs in an effect since effects fire after paint.
  if (pendingScope) instance.addLoadingScope(pendingScope);

  // Tag every recordUsage call from this render with the page's scope so
  // the devtools panel can filter misses from previous routes. Runs on
  // every render — covers both the cold-load and the already-cached paths.
  instance.setActiveScope(scope);

  useEffect(() => {
    // Written out here, not behind a helper: production builds replace the
    // flag with `false`, and nothing is tracked there.
    if (!(typeof __VITE_I18N_DEV__ !== 'undefined' ? __VITE_I18N_DEV__ : isDevRuntime())) return;
    if (pendingScope) return () => { instance.removeLoadingScope(pendingScope); };
    if (scope) instance.removeLoadingScope(scope);
  }, [scope, pendingScope, instance]);

  const ready = dictsReady && scopeReady;

  return {
    t: translations.t,
    get: translations.get,
    has: translations.has,
    exists: translations.exists,
    tryGet: translations.tryGet,
    require: translations.require,
    translations,
    ready,
    locale,
  };
}
