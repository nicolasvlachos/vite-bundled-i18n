import fs from 'node:fs';
import path from 'node:path';

/**
 * Per-run cache of locale files for the build emitters.
 *
 * Every emitter used to re-read, re-parse and re-flatten each locale file
 * once per scope, which made `compileAll` O(scopes × locales × locale size).
 * A store memoises those three steps so each file is read and parsed once
 * per store.
 *
 * Create one store per build run (inside `compileAll`, `generateBundles` or
 * `emitBundlesArtifacts`), never at module scope: watch mode and repeated
 * `vite build` calls in one process must always see the current files.
 *
 * Values handed out are shared between callers and must be treated as
 * read-only. `pruneNamespace` and `flattenKeys` never mutate their input.
 *
 * @internal
 */
export interface LocaleStore {
  /** Absolute locales directory this store reads from. */
  readonly localesDir: string;
  /**
   * Namespace names of a locale, in `fs.readdirSync` order. That is the
   * order the emitters have always used, so it fixes the insertion order of
   * every flattened map (and therefore the bytes of compiled modules).
   * Empty when the locale directory doesn't exist.
   */
  namespaces(locale: string): readonly string[];
  /** Parsed namespace JSON, or `null` when the file doesn't exist. */
  namespace(locale: string, namespace: string): Record<string, unknown> | null;
  /**
   * Every namespace of a locale flattened into one map of fully qualified
   * keys (`ns.a.b`) to string values. Same contents and insertion order as
   * flattening each namespace in {@link namespaces} order.
   */
  fullMap(locale: string): ReadonlyMap<string, string>;
  /**
   * Position of each key in {@link fullMap}'s insertion order. Lets callers
   * pick a few keys out of a large map in map order without scanning it.
   */
  fullMapIndex(locale: string): ReadonlyMap<string, number>;
}

/**
 * Flattens a nested translation object into `target`, prefixing every key
 * with `prefix` (which must already end with a dot, e.g. `'products.'`).
 *
 * Writes straight into one accumulator instead of building a map per
 * nesting level. Insertion order and last-write-wins semantics are the same
 * as building nested maps and copying them into their parent.
 *
 * Only string leaves are kept; arrays recurse by index; other values
 * (numbers, booleans, null) are skipped.
 *
 * @internal
 */
export function flattenNamespaceInto(
  target: Map<string, string>,
  data: Record<string, unknown>,
  prefix: string,
): void {
  for (const key of Object.keys(data)) {
    const value = data[key];
    const fullKey = `${prefix}${key}`;
    if (typeof value === 'string') {
      target.set(fullKey, value);
    } else if (typeof value === 'object' && value !== null) {
      flattenNamespaceInto(target, value as Record<string, unknown>, `${fullKey}.`);
    }
  }
}

/**
 * Creates an empty per-run {@link LocaleStore} for `localesDir`.
 *
 * @internal
 */
export function createLocaleStore(localesDir: string): LocaleStore {
  const namespaceLists = new Map<string, string[]>();
  const parsed = new Map<string, Record<string, unknown> | null>();
  const fullMaps = new Map<string, Map<string, string>>();
  const fullMapIndexes = new Map<string, Map<string, number>>();

  function namespaces(locale: string): readonly string[] {
    let list = namespaceLists.get(locale);
    if (!list) {
      const localeDir = path.join(localesDir, locale);
      list = fs.existsSync(localeDir)
        ? fs.readdirSync(localeDir)
          .filter((file) => file.endsWith('.json'))
          .map((file) => file.replace(/\.json$/, ''))
        : [];
      namespaceLists.set(locale, list);
    }
    return list;
  }

  function namespace(locale: string, ns: string): Record<string, unknown> | null {
    const cacheKey = `${locale}\0${ns}`;
    if (parsed.has(cacheKey)) return parsed.get(cacheKey)!;
    const filePath = path.join(localesDir, locale, `${ns}.json`);
    const data = fs.existsSync(filePath)
      ? JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>
      : null;
    parsed.set(cacheKey, data);
    return data;
  }

  function fullMap(locale: string): ReadonlyMap<string, string> {
    let map = fullMaps.get(locale);
    if (!map) {
      map = new Map<string, string>();
      for (const ns of namespaces(locale)) {
        const data = namespace(locale, ns);
        if (!data) continue;
        flattenNamespaceInto(map, data, `${ns}.`);
      }
      fullMaps.set(locale, map);
    }
    return map;
  }

  function fullMapIndex(locale: string): ReadonlyMap<string, number> {
    let index = fullMapIndexes.get(locale);
    if (!index) {
      index = new Map<string, number>();
      let position = 0;
      for (const key of fullMap(locale).keys()) index.set(key, position++);
      fullMapIndexes.set(locale, index);
    }
    return index;
  }

  return { localesDir, namespaces, namespace, fullMap, fullMapIndex };
}

/**
 * Returns `store` when it reads from `localesDir`, otherwise a fresh store.
 * Guards against a caller passing a store built for a different directory.
 *
 * @internal
 */
export function localeStoreFor(localesDir: string, store?: LocaleStore): LocaleStore {
  return store && store.localesDir === localesDir ? store : createLocaleStore(localesDir);
}
