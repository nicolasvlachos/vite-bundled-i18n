/**
 * Golden-output guard for the build pipeline.
 *
 * Runs `generateBundles`, `compileAll`, `generateDictionaryModule`,
 * `flattenNamespace` and `emitBundlesArtifacts` over a deterministic fixture
 * and compares a sha256 of every emitted file with the committed snapshot in
 * `__fixtures__/build-output-parity.json`.
 *
 * Performance work on the emit pipeline must keep every byte identical. If a
 * change here is intentional (it should be rare, and called out in the
 * CHANGELOG), regenerate the snapshot with:
 *
 *   UPDATE_PARITY_SNAPSHOT=1 npx vitest run src/__tests__/extractor/build-output-parity.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateBundles } from '../../extractor/bundle-generator';
import {
  compileAll,
  flattenNamespace,
  generateDictionaryModule,
} from '../../extractor/compiler';
import { emitBundlesArtifacts, resolveBuildPaths } from '../../plugin/buildPlugin';
import type { DictionaryConfig } from '../../core/types';
import type { ExtractedKey } from '../../extractor/types';
import type { ProjectAnalysis, RouteAnalysis } from '../../extractor/walker-types';

const SNAPSHOT_PATH = path.join(__dirname, '__fixtures__', 'build-output-parity.json');
const FAKE_ROOT = '/parity-fixture';

// ---------------------------------------------------------------------------
// Fixture: locale files
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

/** Deterministic nested namespace: sections → groups → leaves, 3–4 levels. */
function makeNamespace(ns: string, locale: string, sections: number, leaves: number): Json {
  const data: Json = {};
  for (let s = 0; s < sections; s++) {
    const section: Json = {};
    for (let g = 0; g < 3; g++) {
      const group: Json = {};
      for (let l = 0; l < leaves; l++) {
        group[`k${l}`] = `${locale}:${ns}.s${s}.g${g}.k${l}`;
      }
      if (g === 2) {
        group.deeper = { leaf: `${locale}:${ns}.s${s}.deeper` };
      }
      section[`g${g}`] = group;
    }
    section.title = `${locale}:${ns} section ${s}`;
    data[`s${s}`] = section;
  }
  return data;
}

function localeFixtures(): Record<string, Record<string, Json>> {
  const nsNames = ['products', 'cart', 'admin', 'users', 'orders'];
  const en: Record<string, Json> = {};
  const bg: Record<string, Json> = {};
  const de: Record<string, Json> = {};

  for (const ns of nsNames) {
    en[ns] = makeNamespace(ns, 'en', 3, 4);
    bg[ns] = makeNamespace(ns, 'bg', 2, 3); // fewer keys → fallbacks to en
    if (ns !== 'orders') de[ns] = makeNamespace(ns, 'de', 3, 2); // no orders.json in de
  }

  en.shared = { ok: 'OK', cancel: 'Cancel', loading: 'Loading…', nav: { home: 'Home', back: 'Back' } };
  bg.shared = { ok: 'Добре', cancel: 'Отказ', nav: { home: 'Начало' } };
  de.shared = { ok: 'OK', cancel: 'Abbrechen', loading: 'Laden…', nav: { home: 'Start', back: 'Zurück' } };

  en.actions = { save: 'Save', delete: 'Delete', confirm: { title: 'Are you sure?', body: 'This cannot be undone.' } };
  bg.actions = { save: 'Запази', delete: 'Изтрий' };

  en.status = {
    labels: { active: 'Active', pending: 'Pending', failed: 'Failed' },
    codes: { e1: 'Error one', e2: 'Error two' },
  };
  bg.status = { labels: { active: 'Активен' }, codes: { e1: 'Грешка едно' } };

  en.deep = { a: { b: { c: { d: 'four levels', e: 'sibling' }, f: 'three' }, g: 'two' } };
  bg.deep = { a: { b: { c: { d: 'четири нива' } } } };

  // Escaping, arrays, unicode, placeholders and a dotted-key collision
  // ("x.y" literal key vs nested x → y) that exercises flatten ordering.
  en.weird = {
    quote: "it's",
    backslash: 'C:\\path\\to',
    newline: 'line one\nline two',
    unicode: 'emoji 🎉 and ünïcödé',
    param: 'Hello {{name}}, you have {{count}} items',
    arr: ['zero', 'one', { nested: 'two-nested' }],
    'x.y': 'literal dotted',
    x: { y: 'nested xy', z: 'nested xz' },
  };
  bg.weird = { quote: 'на него', x: { y: 'вложено' } };

  en.empty = {};
  bg.empty = {};

  // Namespace that only exists in a non-default locale.
  bg.bgonly = { hello: 'Здравей' };

  return { en, bg, de };
}

function writeLocales(localesDir: string): void {
  for (const [locale, namespaces] of Object.entries(localeFixtures())) {
    const dir = path.join(localesDir, locale);
    fs.mkdirSync(dir, { recursive: true });
    for (const [ns, data] of Object.entries(namespaces)) {
      fs.writeFileSync(path.join(dir, `${ns}.json`), JSON.stringify(data, null, 2));
    }
  }
}

// ---------------------------------------------------------------------------
// Fixture: analysis
// ---------------------------------------------------------------------------

let keyLine = 0;
function k(key: string): ExtractedKey {
  keyLine++;
  return { key, dynamic: false, line: keyLine, column: 0 };
}
function dyn(key: string, staticPrefix: string): ExtractedKey {
  keyLine++;
  return { key, dynamic: true, staticPrefix, line: keyLine, column: 4 };
}

function route(id: string, scopes: string[], keys: ExtractedKey[]): RouteAnalysis {
  const entryPoint = `${FAKE_ROOT}/src/pages/${id}.tsx`;
  return {
    entryPoint,
    routeId: id,
    scopes,
    entryScopes: scopes.slice(0, 1),
    keys,
    files: [entryPoint],
  };
}

function buildAnalysis(): ProjectAnalysis {
  keyLine = 0;
  const routes: RouteAnalysis[] = [
    route('products/index', ['products.index'], [
      k('products.s0.title'),
      k('products.s0.g0.k0'),
      k('products.s0.g0.k1'),
      dyn('products.s1.g1.${id}', 'products.s1.g1.'),
      k('shared.ok'),
      k('shared.nav.home'),
      k('cart.s0.g0.k0'),
      k('cart.s2.g2.deeper.leaf'),
      k('status.labels.active'),
      k('status.codes.e1'),
      k('admin.s0.title'),
      k('missing.ns.key'),
    ]),
    route('products/show', ['products.show', 'products.reviews'], [
      k('products.s1.title'),
      k('products.s2.g2.deeper'),
      k('products.s2.g1.k3'),
      k('users.s0.g0.k0'),
      k('weird.quote'),
      k('actions.save'),
      k('shared.cancel'),
    ]),
    route('cart/index', ['cart'], [
      k('cart.s0.title'),
      k('cart.s1.g0.k0'),
      k('cart.s1.g0.k1'),
      k('cart.s1.g0.k2'),
      k('products.s0.g2.k3'),
      k('orders.s1.g1.k1'),
      k('shared.loading'),
    ]),
    route('admin/users', ['admin.users'], [
      k('admin.s0.g0.k0'),
      k('admin.s1.g2.deeper.leaf'),
      k('admin.secret.token'),
      dyn('users.s2.${section}', 'users.s2.'),
      k('actions.confirm.title'),
    ]),
    route('deep/page', ['deep.a'], [
      k('deep.a.b.c.d'),
      k('deep.a.b.f'),
      k('deep.a.g'),
      k('weird.x.y'),
    ]),
    route('weird/page', ['weird'], [
      k('weird.quote'),
      k('weird.backslash'),
      k('weird.newline'),
      k('weird.unicode'),
      k('weird.param'),
      k('weird.arr.0'),
      k('weird.arr.2.nested'),
      k('weird.x.y'),
      k('weird.x.z'),
      k('shared.ok'),
    ]),
    route('empty/page', ['empty'], [k('empty.nothing'), k('shared.ok')]),
    route('ghost/page', ['ghost.page'], [k('ghost.page.title'), k('orders.s0.title')]),
    route('orders/index', ['orders.index', 'orders'], [
      k('orders.s0.g0.k0'),
      k('orders.s0.g0.k3'),
      k('orders.s2.title'),
      k('status.labels.failed'),
      k('status.codes.e2'),
      k('shared.nav.back'),
      k('bgonly.hello'),
    ]),
  ];

  const seen = new Map<string, ExtractedKey>();
  for (const r of routes) for (const key of r.keys) if (!seen.has(key.key)) seen.set(key.key, key);

  return {
    routes,
    availableNamespaces: ['actions', 'admin', 'cart', 'deep', 'empty', 'orders', 'products', 'shared', 'status', 'users', 'weird'],
    allKeys: [...seen.values()],
    sharedNamespaces: ['shared'],
  };
}

// ---------------------------------------------------------------------------
// Topologies
// ---------------------------------------------------------------------------

interface Topology {
  name: string;
  dictionaries?: Record<string, DictionaryConfig>;
  crossNamespacePacking: boolean;
}

const TOPOLOGIES: Topology[] = [
  {
    name: 'named-dicts-packed',
    dictionaries: {
      global: { keys: ['shared', 'actions'] },
      admin: { include: ['admin.*'], exclude: ['admin.secret.*'] },
      status: { include: ['status.labels.*'], priority: 5 },
    },
    crossNamespacePacking: true,
  },
  { name: 'legacy-shared', crossNamespacePacking: false },
  { name: 'legacy-shared-packed', crossNamespacePacking: true },
];

const LOCALES = ['en', 'bg', 'de'];
const DEFAULT_LOCALE = 'en';

// ---------------------------------------------------------------------------
// Hashing helpers
// ---------------------------------------------------------------------------

function sha256(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function hashTree(dir: string, exclude: (rel: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(dir, full).split(path.sep).join('/');
        if (exclude(rel)) continue;
        out[rel] = sha256(fs.readFileSync(full));
      }
    }
  };
  walk(dir);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

// ---------------------------------------------------------------------------
// Run every emitter once per topology
// ---------------------------------------------------------------------------

let tmpDir: string;
let localesDir: string;
let actual: Record<string, Record<string, string>>;

function runTopology(topology: Topology): Record<string, string> {
  const base = path.join(tmpDir, topology.name);
  const analysis = buildAnalysis();
  const result: Record<string, string> = {};

  // 1. Low-level emitters.
  const bundlesDir = path.join(base, 'bundles');
  const bundles = generateBundles(analysis, {
    localesDir,
    locales: LOCALES,
    outDir: bundlesDir,
    dictionaries: topology.dictionaries,
    crossNamespacePacking: topology.crossNamespacePacking,
  });
  for (const [rel, hash] of Object.entries(hashTree(bundlesDir))) result[`bundles/${rel}`] = hash;
  result['bundles.meta'] = sha256(JSON.stringify(
    bundles.map((b) => ({ ...b, filePath: path.relative(bundlesDir, b.filePath) })),
  ));

  const compiledDir = path.join(base, 'compiled');
  compileAll(analysis, {
    localesDir,
    locales: LOCALES,
    defaultLocale: DEFAULT_LOCALE,
    outDir: compiledDir,
    dictionaries: topology.dictionaries,
    crossNamespacePacking: topology.crossNamespacePacking,
  });
  for (const [rel, hash] of Object.entries(hashTree(compiledDir))) result[`compiled/${rel}`] = hash;

  // 2. Public single-dictionary entry point (wrapper around the shared path).
  for (const dictName of Object.keys(topology.dictionaries ?? {})) {
    for (const locale of LOCALES) {
      result[`dictModule/${locale}/${dictName}.js`] = sha256(generateDictionaryModule(
        localesDir, locale, DEFAULT_LOCALE, topology.dictionaries!, dictName,
      ));
    }
  }

  // 3. The orchestrator the build plugin calls in closeBundle.
  const rootDir = path.join(base, 'project');
  const options = {
    rootDir,
    viteOutDir: path.join(base, 'vite-out'),
    sharedConfig: {
      localesDir,
      dictionaries: topology.dictionaries,
      bundling: { crossNamespacePacking: topology.crossNamespacePacking },
    },
    buildConfig: {
      pages: ['src/pages/**/*.tsx'],
      locales: LOCALES,
      defaultLocale: DEFAULT_LOCALE,
      cache: false,
    },
  };
  const resolved = resolveBuildPaths(options);
  emitBundlesArtifacts(analysis, options, resolved);
  for (const [rel, hash] of Object.entries(hashTree(resolved.assetsOutDir))) {
    result[`emit/assets/${rel}`] = hash;
  }
  for (const [rel, hash] of Object.entries(
    // build-stamp.json carries a timestamp; everything else must be stable.
    hashTree(resolved.generatedOutDir, (rel) => rel === 'build-stamp.json'),
  )) {
    result[`emit/generated/${rel}`] = hash;
  }

  return result;
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-parity-'));
  localesDir = path.join(tmpDir, 'locales');
  writeLocales(localesDir);

  actual = {};
  for (const topology of TOPOLOGIES) {
    actual[topology.name] = runTopology(topology);
  }

  // flattenNamespace is exported; pin its ordering on the edge-case fixture.
  const flat = flattenNamespace('weird', localeFixtures().en.weird as Json);
  actual['flattenNamespace'] = { weird: sha256(JSON.stringify([...flat])) };

  if (process.env.UPDATE_PARITY_SNAPSHOT === '1') {
    fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
    fs.writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(actual, null, 2)}\n`);
  }
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('build output parity (golden hashes)', () => {
  it('has a committed snapshot', () => {
    expect(
      fs.existsSync(SNAPSHOT_PATH),
      `Missing ${SNAPSHOT_PATH}. Generate it on known-good code with UPDATE_PARITY_SNAPSHOT=1.`,
    ).toBe(true);
  });

  it('emits a non-trivial set of files', () => {
    for (const topology of TOPOLOGIES) {
      const files = Object.keys(actual[topology.name]);
      expect(files.some((f) => f.startsWith('bundles/'))).toBe(true);
      expect(files.some((f) => f.startsWith('compiled/'))).toBe(true);
      expect(files.some((f) => f.startsWith('emit/assets/compiled/'))).toBe(true);
      expect(files.length).toBeGreaterThan(30);
    }
  });

  for (const topology of [...TOPOLOGIES.map((t) => t.name), 'flattenNamespace']) {
    it(`${topology}: every emitted file is byte-identical to the snapshot`, () => {
      const expected = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf-8')) as Record<string, Record<string, string>>;
      expect(actual[topology]).toEqual(expected[topology]);
    });
  }
});
