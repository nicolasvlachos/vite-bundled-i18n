import type { ExtractedKey } from './types';
import type { ProjectAnalysis } from './walker-types';

/** Fully qualified locale keys (`ns.a.b`) of one namespace. */
export type NamespaceKeys = (namespace: string) => Iterable<string>;

/** Finds the locale keys a dynamic key such as `` `status.${s}` `` can produce. */
export type DynamicKeyMatcher = (key: ExtractedKey) => readonly string[];

/**
 * Namespace of an extracted key, or undefined when it has none.
 *
 * For a dynamic key the first dot must be part of its fixed start:
 * `` `status.${s}` `` is in `status`, `` `sta${x}` `` could be in any.
 */
export function keyNamespace(key: ExtractedKey): string | undefined {
  const source = key.dynamic
    ? key.staticParts?.[0] ?? key.staticPrefix ?? key.key
    : key.key;
  const dotIndex = source.indexOf('.');
  return dotIndex === -1 ? undefined : source.slice(0, dotIndex);
}

/** Whether filling in the unknown parts of `pattern` can give `candidate`. */
function canProduce(pattern: ExtractedKey, candidate: string): boolean {
  if (!pattern.staticPrefix) return false;
  const parts = pattern.staticParts;
  if (!parts) return candidate.startsWith(pattern.staticPrefix);

  const head = parts[0];
  const tail = parts[parts.length - 1];
  if (candidate.length < head.length + tail.length) return false;
  if (!candidate.startsWith(head) || !candidate.endsWith(tail)) return false;

  // The parts in between must appear in order, without overlapping the tail.
  const end = candidate.length - tail.length;
  let position = head.length;
  for (const part of parts.slice(1, -1)) {
    const found = candidate.indexOf(part, position);
    if (found === -1 || found + part.length > end) return false;
    position = found + part.length;
  }
  return true;
}

/**
 * Creates a matcher over the given locale keys. Keys of a namespace are read
 * on first use and each distinct pattern is matched once, however many pages
 * share the component it comes from.
 */
export function createDynamicKeyMatcher(keysOf: NamespaceKeys): DynamicKeyMatcher {
  const namespaces = new Map<string, readonly string[]>();
  const matches = new Map<string, readonly string[]>();

  return (key) => {
    if (!key.dynamic || !key.staticPrefix) return [];
    const namespace = keyNamespace(key);
    if (namespace === undefined) return [];

    const signature = JSON.stringify(key.staticParts ?? key.staticPrefix);
    let matched = matches.get(signature);
    if (!matched) {
      let keys = namespaces.get(namespace);
      if (!keys) {
        keys = [...new Set(keysOf(namespace))];
        namespaces.set(namespace, keys);
      }
      matched = keys.filter((candidate) => canProduce(key, candidate));
      matches.set(signature, matched);
    }
    return matched;
  };
}

/** Groups fully qualified keys by namespace, for {@link createDynamicKeyMatcher}. */
export function groupByNamespace(keys: Iterable<string>): NamespaceKeys {
  let groups: Map<string, string[]> | undefined;
  return (namespace) => {
    if (!groups) {
      groups = new Map();
      for (const key of keys) {
        const dotIndex = key.indexOf('.');
        if (dotIndex === -1) continue;
        const group = key.slice(0, dotIndex);
        const list = groups.get(group);
        if (list) list.push(key);
        else groups.set(group, [key]);
      }
    }
    return groups.get(namespace) ?? [];
  };
}

/**
 * Every key the project's routes use: the static ones, plus the locale keys
 * its dynamic keys can produce.
 */
export function collectUsedKeys(analysis: ProjectAnalysis, keysOf: NamespaceKeys): Set<string> {
  const matcher = createDynamicKeyMatcher(keysOf);
  const used = new Set<string>();
  for (const route of analysis.routes) {
    for (const key of route.keys) {
      if (!key.dynamic) used.add(key.key);
    }
  }
  for (const route of analysis.routes) {
    for (const key of route.keys) {
      for (const match of matcher(key)) used.add(match);
    }
  }
  return used;
}
