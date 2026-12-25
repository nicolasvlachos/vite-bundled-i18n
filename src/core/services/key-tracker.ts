import { inferNamespace } from '../resolver';
import type { KeyUsageEntry } from '../types';

const DEFAULT_MAX_ENTRIES = 10_000;
const DROP_FRACTION = 0.2;

/** Function signature accepted by {@link KeyTracker.warnMissing}. */
type WarnFn = (message: string) => void;

/**
 * Track translation key usage and missing-key warnings at dev time.
 *
 * In production mode (`enabled = false`) every method is a no-op so the
 * tracker adds zero runtime cost.
 */
export interface KeyTracker {
  /**
   * Record a single key lookup. Entries are tagged with the current epoch
   * so devtools can filter stale entries after a locale change or reset.
   *
   * @param key - Fully qualified translation key.
   * @param namespace - Namespace extracted from the key.
   * @param locale - Locale used for the lookup.
   * @param resolvedFrom - Where the translated value came from.
   * @param scope - Scope that triggered the lookup. Defaults to the active one.
   */
  recordUsage(
    key: string,
    namespace: string,
    locale: string,
    resolvedFrom: KeyUsageEntry['resolvedFrom'],
    scope?: string,
  ): void;

  /**
   * Return all recorded key-usage entries.
   *
   * @returns A mutable reference to the internal entries array.
   */
  getKeyUsage(): KeyUsageEntry[];

  /**
   * Return the current epoch. Devtools compare each entry's `epoch` field
   * against this value to drop stale rows from previous routes/locales.
   */
  getEpoch(): number;

  /**
   * Bump the epoch without clearing entries. Call this on locale change
   * or namespace unload — old entries stay in memory (for "all keys ever
   * used" views) but the devtools panel filters them out.
   */
  bumpEpoch(): void;

  /**
   * Clear all entries and bump the epoch. Call from HMR hooks and explicit
   * host-app reset paths.
   */
  reset(): void;

  /**
   * Emit a console warning for a missing key, deduplicating by key string.
   *
   * @param key - The translation key that could not be resolved.
   * @param locale - The locale that was active during the lookup.
   * @param warn - Optional override for `console.warn`.
   */
  warnMissing(key: string, locale: string, warn?: WarnFn): void;

  /**
   * Record a key that has no translation and warn about it, unless a scope
   * that can still bring it is loading.
   */
  recordMissing(key: string, namespace: string, locale: string): void;

  /** Mark a scope as loading, and as the active one. */
  addLoadingScope(scope: string): void;

  /** Mark a scope as no longer loading. */
  removeLoadingScope(scope: string): void;

  /**
   * Set the scope the host adapter is currently rendering under, if any.
   * `useI18n(scope)` does so on every render. It is put on every
   * {@link KeyUsageEntry.scope}, so the devtools panel can filter stale
   * entries from other routes without waiting for a locale change.
   */
  setActiveScope(scope: string | undefined): void;
}

/**
 * Create a {@link KeyTracker} instance.
 *
 * When `enabled` is `false` the returned object is a complete no-op — all
 * methods return immediately (or return an empty array) without allocating
 * any tracking state.
 *
 * @param enabled - Whether tracking is active (typically `true` only in dev).
 * @param maxEntries - Maximum entries to retain before dropping the oldest 20%.
 * @returns A new {@link KeyTracker}.
 */
export function createKeyTracker(
  enabled: boolean,
  maxEntries = DEFAULT_MAX_ENTRIES,
): KeyTracker {
  if (!enabled) {
    return {
      recordUsage() {},
      getKeyUsage() { return []; },
      getEpoch() { return 0; },
      bumpEpoch() {},
      reset() {},
      warnMissing() {},
      recordMissing() {},
      addLoadingScope() {},
      removeLoadingScope() {},
      setActiveScope() {},
    };
  }

  let entries: KeyUsageEntry[] = [];
  const warnedKeys = new Set<string>();
  let epoch = 0;
  /** Scopes currently being loaded by useI18n hooks. */
  const loadingScopes = new Set<string>();
  let activeScope: string | undefined;

  const tracker: KeyTracker = {
    recordUsage(key, namespace, locale, resolvedFrom, scope = activeScope) {
      if (entries.length >= maxEntries) {
        entries.splice(0, Math.floor(maxEntries * DROP_FRACTION));
      }
      entries.push({ key, namespace, locale, resolvedFrom, scope, epoch });
    },

    getKeyUsage() {
      return entries;
    },

    getEpoch() {
      return epoch;
    },

    bumpEpoch() {
      epoch++;
    },

    reset() {
      entries = [];
      warnedKeys.clear();
      epoch++;
    },

    warnMissing(key, locale, warn) {
      if (warnedKeys.has(key)) return;
      warnedKeys.add(key);
      const message = `vite-bundled-i18n: Missing translation for "${key}" in locale "${locale}". Returning key as fallback.`;
      if (warn) {
        warn(message);
      } else {
        console.warn(message);
      }
    },

    recordMissing(key, namespace, locale) {
      // A scope like 'products.index' covers keys starting with 'products.'
      for (const scope of loadingScopes) {
        if (key.startsWith(`${inferNamespace(scope)}.`)) return;
      }
      tracker.recordUsage(key, namespace, locale, 'key-as-value');
      tracker.warnMissing(key, locale);
    },

    addLoadingScope(scope) {
      loadingScopes.add(scope);
      activeScope = scope;
    },

    removeLoadingScope(scope) {
      loadingScopes.delete(scope);
    },

    setActiveScope(scope) {
      activeScope = scope;
    },
  };

  return tracker;
}
