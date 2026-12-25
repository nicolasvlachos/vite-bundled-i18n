import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLocaleStore,
  localeStoreFor,
} from '../../extractor/locale-store';
import { compileAll, flattenNamespace } from '../../extractor/compiler';
import { generateBundles, pruneNamespace } from '../../extractor/bundle-generator';
import { emitBundlesArtifacts, resolveBuildPaths } from '../../plugin/buildPlugin';
import type { ProjectAnalysis } from '../../extractor/walker-types';

let tmpDir: string;
let localesDir: string;

function writeLocale(locale: string, ns: string, data: unknown): void {
  const dir = path.join(localesDir, locale);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${ns}.json`), JSON.stringify(data));
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-locale-store-'));
  localesDir = path.join(tmpDir, 'locales');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('createLocaleStore', () => {
  it('parses a namespace once and returns the same object afterwards', () => {
    writeLocale('en', 'shared', { ok: 'OK' });
    const store = createLocaleStore(localesDir);
    const spy = vi.spyOn(fs, 'readFileSync');

    const first = store.namespace('en', 'shared');
    const second = store.namespace('en', 'shared');

    expect(first).toEqual({ ok: 'OK' });
    expect(second).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('returns null for a missing namespace or locale', () => {
    writeLocale('en', 'shared', { ok: 'OK' });
    const store = createLocaleStore(localesDir);

    expect(store.namespace('en', 'nope')).toBeNull();
    expect(store.namespace('xx', 'shared')).toBeNull();
    expect(store.namespaces('xx')).toEqual([]);
    expect(store.fullMap('xx').size).toBe(0);
  });

  it('lists namespaces in readdir order', () => {
    writeLocale('en', 'b', {});
    writeLocale('en', 'a', {});
    writeLocale('en', 'c', {});
    fs.writeFileSync(path.join(localesDir, 'en', 'notes.txt'), 'ignored');
    const store = createLocaleStore(localesDir);

    const expected = fs.readdirSync(path.join(localesDir, 'en'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace(/\.json$/, ''));
    expect(store.namespaces('en')).toEqual(expected);
  });

  it('builds the same full map as flattening each namespace in order', () => {
    writeLocale('en', 'products', { show: { title: 'Title', meta: { a: 'A' } }, list: 'List' });
    writeLocale('en', 'weird', { 'x.y': 'literal', x: { y: 'nested' }, arr: ['zero', { n: 'one' }], n: 5 });
    const store = createLocaleStore(localesDir);

    const expected = new Map<string, string>();
    for (const ns of store.namespaces('en')) {
      for (const [k, v] of flattenNamespace(ns, store.namespace('en', ns)!)) expected.set(k, v);
    }

    expect([...store.fullMap('en')]).toEqual([...expected]);
    expect(store.fullMap('en')).toBe(store.fullMap('en'));
    expect([...store.fullMapIndex('en')]).toEqual([...expected.keys()].map((k, i) => [k, i]));
  });

  it('localeStoreFor reuses a matching store and replaces a mismatched one', () => {
    const store = createLocaleStore(localesDir);
    expect(localeStoreFor(localesDir, store)).toBe(store);
    expect(localeStoreFor(path.join(tmpDir, 'other'), store)).not.toBe(store);
    expect(localeStoreFor(localesDir).localesDir).toBe(localesDir);
  });
});

describe('flattenNamespace', () => {
  it('keeps insertion order and last-write-wins for colliding dotted keys', () => {
    const flat = flattenNamespace('ns', { 'a.b': 'literal', a: { b: 'nested', c: 'C' }, z: 'Z' });
    expect([...flat]).toEqual([
      ['ns.a.b', 'nested'],
      ['ns.a.c', 'C'],
      ['ns.z', 'Z'],
    ]);
  });

  it('honours an explicit prefix', () => {
    expect([...flattenNamespace('ns', { a: 'A' }, 'custom.path')]).toEqual([['custom.path.a', 'A']]);
  });
});

describe('pruneNamespace input safety', () => {
  it('never writes into the input, even for overlapping key paths', () => {
    const input = deepFreeze({
      show: { title: 'T', meta: { a: 'A', b: 'B' } },
      arr: ['zero', 'one'],
      list: 'L',
    });
    const before = JSON.stringify(input);

    // Frozen input + strict mode: any write into it would throw.
    const pruned = pruneNamespace(input, ['show', 'show.meta.a', 'arr', 'arr.0', 'list', 'show.title']);

    expect(JSON.stringify(input)).toBe(before);
    expect(pruned).toEqual({
      show: { title: 'T', meta: { a: 'A', b: 'B' } },
      arr: ['zero', 'one'],
      list: 'L',
    });
  });

  it('still builds fresh containers for leaf-first paths', () => {
    const input = deepFreeze({ show: { title: 'T', meta: { a: 'A', b: 'B' } } });
    const pruned = pruneNamespace(input, ['show.meta.a', 'show.title']) as { show: { meta: object } };
    expect(pruned).toEqual({ show: { meta: { a: 'A' }, title: 'T' } });
    expect(pruned.show.meta).not.toBe(input.show.meta);
  });
});

describe('locale files are read once per build', () => {
  const NAMESPACES = ['shared', 'products', 'cart', 'admin'];
  const LOCALES = ['en', 'bg'];

  function setupProject(): ProjectAnalysis {
    for (const locale of LOCALES) {
      for (const ns of NAMESPACES) {
        writeLocale(locale, ns, { title: `${locale} ${ns}`, nested: { a: 'A', b: { c: 'C' } } });
      }
    }
    const scopes = ['products.index', 'products.show', 'cart', 'admin.users', 'admin.roles', 'shared.page'];
    const routes = scopes.map((scope, i) => {
      const ns = scope.split('.')[0];
      const keys = [`${ns}.title`, `${ns}.nested.b.c`, `shared.title`, `cart.nested.a`].map((key, j) => ({
        key, dynamic: false, line: i * 10 + j, column: 0,
      }));
      return {
        entryPoint: `/fake/${scope}.tsx`, routeId: scope, scopes: [scope], entryScopes: [scope], keys, files: [],
      };
    });
    return {
      routes,
      availableNamespaces: NAMESPACES,
      allKeys: routes.flatMap((r) => r.keys),
      sharedNamespaces: [],
    };
  }

  function localeReads(spy: ReturnType<typeof vi.spyOn>): string[] {
    return spy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((file: string) => file.startsWith(localesDir + path.sep));
  }

  const dictionaries = { global: { keys: ['shared'] } };
  const fileCount = NAMESPACES.length * LOCALES.length;

  it('compileAll', () => {
    const analysis = setupProject();
    const spy = vi.spyOn(fs, 'readFileSync');
    compileAll(analysis, {
      localesDir, locales: LOCALES, defaultLocale: 'en', outDir: path.join(tmpDir, 'compiled'),
      dictionaries, crossNamespacePacking: true,
    });
    const reads = localeReads(spy);
    expect(reads).toHaveLength(fileCount);
    expect(new Set(reads).size).toBe(fileCount);
  });

  it('generateBundles', () => {
    const analysis = setupProject();
    const spy = vi.spyOn(fs, 'readFileSync');
    generateBundles(analysis, {
      localesDir, locales: LOCALES, outDir: path.join(tmpDir, 'bundles'),
      dictionaries, crossNamespacePacking: true,
    });
    const reads = localeReads(spy);
    expect(new Set(reads).size).toBe(reads.length);
  });

  it('emitBundlesArtifacts (bundles + compiled + reports share one store)', () => {
    const analysis = setupProject();
    const options = {
      rootDir: path.join(tmpDir, 'project'),
      viteOutDir: path.join(tmpDir, 'vite-out'),
      sharedConfig: { localesDir, dictionaries, bundling: { crossNamespacePacking: true } },
      buildConfig: { pages: [], locales: LOCALES, defaultLocale: 'en', cache: false as const },
    };
    const spy = vi.spyOn(fs, 'readFileSync');
    emitBundlesArtifacts(analysis, options, resolveBuildPaths(options));
    const reads = localeReads(spy);
    expect(reads).toHaveLength(fileCount);
    expect(new Set(reads).size).toBe(fileCount);
  });

  it('a second build sees edited locale files (no cross-build cache)', () => {
    const analysis = setupProject();
    const outDir = path.join(tmpDir, 'bundles');
    const run = () => generateBundles(analysis, { localesDir, locales: ['en'], outDir });

    run();
    const file = path.join(outDir, 'en', 'products.index.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).products.title).toBe('en products');

    writeLocale('en', 'products', { title: 'edited', nested: { a: 'A', b: { c: 'C' } } });
    run();
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).products.title).toBe('edited');
  });
});
