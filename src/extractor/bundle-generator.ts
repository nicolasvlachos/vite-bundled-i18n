import fs from 'node:fs';
import path from 'node:path';
import type { ProjectAnalysis } from './walker-types';
import type { DictionaryConfig } from '../core/types';
import { resolveDictionaryOwnership, keyMatchesPattern } from './dictionary-ownership';
import { buildScopePlans } from './scope-bundles';
import { flattenNamespaceInto, localeStoreFor, type LocaleStore } from './locale-store';
import { collectUsedKeys, createDynamicKeyMatcher, type NamespaceKeys } from './template-keys';

/**
 * Options for the bundle generator.
 */
export interface BundleGeneratorOptions {
  /** Path to locales directory (absolute). */
  localesDir: string;
  /** Locales to generate bundles for. */
  locales: string[];
  /** Output directory for generated bundles (absolute). */
  outDir: string;
  /** Optional named dictionary configurations. */
  dictionaries?: Record<string, DictionaryConfig>;
  /**
   * Inline cross-namespace keys (tree-shaken) into each scope bundle.
   * See `I18nSharedConfig.bundling.crossNamespacePacking`.
   *
   * @default false
   */
  crossNamespacePacking?: boolean;
  /**
   * Indent bundle JSON (2 spaces). `false` writes minified JSON: same
   * content after `JSON.parse`, fewer bytes to ship and parse.
   *
   * @default true
   */
  pretty?: boolean;
  /**
   * Per-run locale cache to share with other emitters in the same build
   * (see `emitBundlesArtifacts`). Ignored when it was created for a
   * different `localesDir`. A fresh store is created when omitted.
   *
   * @internal
   */
  localeStore?: LocaleStore;
}

/**
 * Metadata about a generated bundle file.
 */
export interface GeneratedBundle {
  /** The route ID or dictionary name this bundle is for. */
  name: string;
  /** The locale this bundle is for. */
  locale: string;
  /** The output file path. */
  filePath: string;
  /** Number of keys in this bundle. */
  keyCount: number;
  /** Number of keys pruned (available but not used). */
  prunedCount: number;
}

/**
 * Flatten a nested object into dot-separated key paths. Null/undefined at
 * the entry or any subtree short-circuits to an empty list — a missing
 * namespace contributes no keys, never throws.
 */
export function flattenKeys(data: object | null | undefined, prefix?: string): string[] {
  const keys: string[] = [];
  flattenKeysInto(keys, data, prefix);
  return keys;
}

/** {@link flattenKeys} into one accumulator instead of an array per level. */
function flattenKeysInto(out: string[], data: object | null | undefined, prefix?: string): void {
  if (data == null) return;
  for (const [k, v] of Object.entries(data)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      flattenKeysInto(out, v as object, fullKey);
    } else {
      out.push(fullKey);
    }
  }
}

/**
 * Number of entries {@link flattenKeys} would return, without building the
 * array.
 */
function countFlatKeys(data: object | null | undefined): number {
  if (data == null) return 0;
  let count = 0;
  for (const v of Object.values(data)) {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      count += countFlatKeys(v as object);
    } else {
      count++;
    }
  }
  return count;
}

/**
 * Set a value at a dot-separated path in a nested object, creating
 * intermediate objects as needed.
 *
 * `owned` holds the containers this prune created. When the path runs into
 * a container that isn't owned, a whole subtree of the input already sits
 * at that path and holds this exact value, so there is nothing to write.
 * Stopping there keeps the input untouched: parsed locale files are shared
 * between scopes for the whole build.
 */
function setNestedValue(
  obj: Record<string, unknown>,
  keyPath: string,
  value: unknown,
  owned: WeakSet<object>,
): void {
  const parts = keyPath.split('.');
  let current: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!(part in current) || typeof current[part] !== 'object' || current[part] === null) {
      const created: Record<string, unknown> = {};
      owned.add(created);
      current[part] = created;
    }
    current = current[part] as Record<string, unknown>;
    if (!owned.has(current)) return;
  }
  current[parts[parts.length - 1]] = value;
}

/**
 * Get a value at a dot-separated path in a nested object.
 * Returns undefined if the path does not exist.
 */
function getNestedValue(obj: Record<string, unknown>, keyPath: string): unknown {
  const parts = keyPath.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * Prune a namespace JSON object to only include the specified key paths.
 *
 * For keys that point to a subtree (object), the entire subtree is included.
 * This supports dynamic keys with a static prefix — the full subtree under
 * the prefix is preserved.
 */
export function pruneNamespace(
  fullData: object,
  usedKeyPaths: string[],
): object {
  const result: Record<string, unknown> = {};
  const owned = new WeakSet<object>([result]);
  for (const keyPath of usedKeyPaths) {
    const value = getNestedValue(fullData as Record<string, unknown>, keyPath);
    if (value !== undefined) {
      setNestedValue(result, keyPath, value, owned);
    }
  }
  return result;
}

/**
 * Generate tree-shaken per-route translation bundles from project analysis.
 */
export function generateBundles(
  analysis: ProjectAnalysis,
  options: BundleGeneratorOptions,
): GeneratedBundle[] {
  const { localesDir, locales, outDir, dictionaries, crossNamespacePacking } = options;
  const bundles: GeneratedBundle[] = [];
  const serialize = options.pretty === false
    ? (data: unknown) => JSON.stringify(data)
    : (data: unknown) => JSON.stringify(data, null, 2);

  // One store per run: each namespace file is read and parsed once, however
  // many scopes reference it. The parsed objects are shared, never mutated.
  const store = localeStoreFor(localesDir, options.localeStore);
  const readNamespaceFile = (locale: string, namespace: string) => store.namespace(locale, namespace);

  // Per parsed namespace: its flattened key list and key count.
  const flatKeysCache = new WeakMap<object, string[]>();
  const flatKeysOf = (data: object): string[] => {
    let keys = flatKeysCache.get(data);
    if (!keys) {
      keys = flattenKeys(data);
      flatKeysCache.set(data, keys);
    }
    return keys;
  };
  const keyCountCache = new WeakMap<object, number>();
  const keyCountOf = (data: object): number => {
    let count = keyCountCache.get(data);
    if (count === undefined) {
      count = flatKeysCache.get(data)?.length ?? countFlatKeys(data);
      keyCountCache.set(data, count);
    }
    return count;
  };

  // Keys any locale has: a template key must also find the ones the default
  // locale is missing.
  const localeKeysOf: NamespaceKeys = (namespace) => {
    const keys = new Map<string, string>();
    for (const locale of locales) {
      const data = readNamespaceFile(locale, namespace);
      if (data) flattenNamespaceInto(keys, data, `${namespace}.`);
    }
    return keys.keys();
  };
  const availableKeys = collectUsedKeys(analysis, localeKeysOf);
  const ownership = resolveDictionaryOwnership(availableKeys, dictionaries);
  const hasNamedDictionaries = ownership.rules.length > 0;
  const sharedNsSet = hasNamedDictionaries ? new Set<string>() : new Set(analysis.sharedNamespaces);

  // Generate per-scope bundles keyed by scope string, matching runtime URLs.
  for (const plan of buildScopePlans(analysis, availableKeys, { crossNamespacePacking })) {
    for (const locale of locales) {
      const bundleData: Record<string, unknown> = {};
      let totalKeyCount = 0;
      let totalPrunedCount = 0;
      const scopeKeys = [...plan.keys].filter((key) => {
        if (ownership.keyOwner.has(key)) return false;
        return !(!hasNamedDictionaries && sharedNsSet.has(plan.namespace));
      });
      const subKeys = scopeKeys
        .filter((key) => key.startsWith(`${plan.namespace}.`))
        .map((key) => key.slice(plan.namespace.length + 1));
      const fullData = readNamespaceFile(locale, plan.namespace);
      if (fullData && subKeys.length > 0) {
        const pruned = pruneNamespace(fullData, [...new Set(subKeys)]);
        bundleData[plan.namespace] = pruned;

        const availableCount = keyCountOf(fullData);
        const keptCount = countFlatKeys(pruned);
        totalKeyCount += keptCount;
        totalPrunedCount += availableCount - keptCount;
      }

      // Cross-namespace extras: tree-shake per foreign namespace and inline.
      if (crossNamespacePacking) {
        for (const [extraNs, extraKeys] of plan.extras) {
          // Skip namespaces fully covered by a dictionary — don't duplicate
          // the always-available layer into every scope bundle.
          const retained = [...extraKeys].filter((k) => !ownership.keyOwner.has(k));
          if (retained.length === 0) continue;
          if (!hasNamedDictionaries && sharedNsSet.has(extraNs)) continue;

          const extraSubKeys = retained
            .filter((key) => key.startsWith(`${extraNs}.`))
            .map((key) => key.slice(extraNs.length + 1));
          if (extraSubKeys.length === 0) continue;

          const extraFullData = readNamespaceFile(locale, extraNs);
          if (!extraFullData) continue;

          const pruned = pruneNamespace(extraFullData, [...new Set(extraSubKeys)]);
          bundleData[extraNs] = pruned;
          totalKeyCount += countFlatKeys(pruned);
        }
      }

      const filePath = path.join(outDir, locale, `${plan.scope}.json`);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, serialize(bundleData));

      bundles.push({
        name: plan.scope,
        locale,
        filePath,
        keyCount: totalKeyCount,
        prunedCount: totalPrunedCount,
      });
    }
  }

  if (hasNamedDictionaries) {
    for (const rule of ownership.rules) {
      // Dictionary bundles include ALL keys from matching namespaces — no tree-shaking.
      // Dictionaries are the "preload everything I need" layer.
      // Only scope bundles are pruned to extracted keys.
      const matchedNamespaces = new Set<string>();

      // Find all namespaces that match this dictionary's include patterns (minus exclude)
      const localeDir = path.join(localesDir, locales[0]);
      let nsFiles: string[] = [];
      try {
        nsFiles = fs.readdirSync(localeDir).filter(f => f.endsWith('.json'));
      } catch { /* dir may not exist */ }

      for (const file of nsFiles) {
        const ns = file.slice(0, -'.json'.length);
        // Check if any key in this namespace would match the include patterns
        if (rule.include.some(pattern => keyMatchesPattern(`${ns}.x`, pattern) || keyMatchesPattern(`${ns}.`, pattern) || pattern === `${ns}.*` || pattern.startsWith(`${ns}.`) || (pattern.endsWith('*') && ns.startsWith(pattern.slice(0, -1))))) {
          matchedNamespaces.add(ns);
        }
      }

      // Also check from the ownership map (covers exact key patterns)
      const ownedKeys = ownership.dictionaryKeys.get(rule.name) ?? new Set<string>();
      for (const key of ownedKeys) {
        const ns = key.split('.')[0];
        if (ns) matchedNamespaces.add(ns);
      }

      for (const locale of locales) {
        const bundleData: Record<string, unknown> = {};
        let totalKeyCount = 0;

        for (const ns of matchedNamespaces) {
          const fullData = readNamespaceFile(locale, ns);
          if (!fullData) continue;

          // Include ALL keys from the namespace that match include and don't match exclude
          const allKeys = flatKeysOf(fullData);
          const includedKeys = allKeys.filter(subKey => {
            const fullKey = `${ns}.${subKey}`;
            const included = rule.include.some(pattern => keyMatchesPattern(fullKey, pattern));
            const excluded = rule.exclude.length > 0 &&
              rule.exclude.some(pattern => keyMatchesPattern(fullKey, pattern));
            return included && !excluded;
          });

          if (includedKeys.length === 0) continue;

          const pruned = pruneNamespace(fullData, includedKeys);
          bundleData[ns] = pruned;
          totalKeyCount += countFlatKeys(pruned);
        }

        const filePath = path.join(outDir, locale, '_dict', `${rule.name}.json`);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, serialize(bundleData));

        bundles.push({
          name: `_dict/${rule.name}`,
          locale,
          filePath,
          keyCount: totalKeyCount,
          prunedCount: 0,
        });
      }
    }

    return bundles;
  }

  // Legacy shared-namespace dictionary bundles
  const matchDynamicKey = createDynamicKeyMatcher(localeKeysOf);
  for (const sharedNs of analysis.sharedNamespaces) {
    // Collect ALL keys used across ALL routes for this namespace
    const allSubKeys = new Set<string>();
    const prefix = `${sharedNs}.`;
    for (const route of analysis.routes) {
      for (const key of route.keys) {
        if (!key.key.startsWith(prefix)) continue;
        for (const usedKey of key.dynamic ? matchDynamicKey(key) : [key.key]) {
          allSubKeys.add(usedKey.slice(prefix.length));
        }
      }
    }

    for (const locale of locales) {
      const fullData = readNamespaceFile(locale, sharedNs);
      if (!fullData) continue;

      const uniqueSubKeys = [...allSubKeys];
      const pruned = pruneNamespace(fullData, uniqueSubKeys);

      const filePath = path.join(outDir, locale, '_dict', `${sharedNs}.json`);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, serialize(pruned));

      const availableCount = keyCountOf(fullData);
      const keptCount = countFlatKeys(pruned);

      bundles.push({
        name: `_dict/${sharedNs}`,
        locale,
        filePath,
        keyCount: keptCount,
        prunedCount: availableCount - keptCount,
      });
    }
  }

  return bundles;
}
