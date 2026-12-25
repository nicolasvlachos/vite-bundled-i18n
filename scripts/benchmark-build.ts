/**
 * Benchmark: build-time emit pipeline (generateBundles / compileAll / closeBundle)
 *
 * Generates a synthetic project shaped like a large consumer app and times
 * the emitters the build plugin runs in `closeBundle`. Also counts
 * `fs.readFileSync` calls under the locales directory, which is the signal
 * for "each locale file is read once per build". Run with:
 *
 *   npx tsx scripts/benchmark-build.ts [--runs=3] [--locales=2] [--namespaces=45] [--scopes=200]
 *
 * Defaults mirror the profiled consumer: 2 locales × 45 namespaces × ~560
 * keys (~25k keys per locale, nested 3–4 levels, ~30-char values), 200 scope
 * plans with cross-namespace extras, 2 named dictionaries.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { generateBundles } from '../src/extractor/bundle-generator';
import { compileAll } from '../src/extractor/compiler';
import { emitBundlesArtifacts, resolveBuildPaths } from '../src/plugin/buildPlugin';
import type { EmitI18nBuildArtifactsOptions } from '../src/plugin/buildPlugin';
import type { DictionaryConfig } from '../src/core/types';
import type { ExtractedKey } from '../src/extractor/types';
import type { ProjectAnalysis, RouteAnalysis } from '../src/extractor/walker-types';

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function arg(name: string, fallback: number): number {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : fallback;
}

const RUNS = arg('runs', 3);
const LOCALE_COUNT = arg('locales', 2);
const NAMESPACE_COUNT = arg('namespaces', 45);
const SCOPE_COUNT = arg('scopes', 200);
const SECTIONS = 4;
const GROUPS = 7;
const LEAVES = 19; // + 1 nested leaf per group → 4 × 7 × 20 = 560 keys / namespace

const LOCALES = ['en', 'bg', 'de', 'fr', 'es', 'it'].slice(0, LOCALE_COUNT);
const DEFAULT_LOCALE = 'en';
const NAMESPACES = Array.from({ length: NAMESPACE_COUNT }, (_, i) => `ns${String(i).padStart(2, '0')}`);
const DICTIONARIES: Record<string, DictionaryConfig> = {
  global: { keys: [NAMESPACES[0], NAMESPACES[1]] },
  admin: { include: [`${NAMESPACES[2]}.*`], exclude: [`${NAMESPACES[2]}.s3.*`] },
};

// ---------------------------------------------------------------------------
// Deterministic PRNG
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Synthetic project
// ---------------------------------------------------------------------------

function makeValue(locale: string, ns: string, s: number, g: number, l: number | string): string {
  return `${locale} ${ns} s${s} g${g} k${l} text value`.padEnd(30, '.');
}

function makeNamespace(locale: string, ns: string): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (let s = 0; s < SECTIONS; s++) {
    const section: Record<string, unknown> = {};
    for (let g = 0; g < GROUPS; g++) {
      const group: Record<string, unknown> = {};
      for (let l = 0; l < LEAVES; l++) group[`k${l}`] = makeValue(locale, ns, s, g, l);
      group.more = { leaf: makeValue(locale, ns, s, g, 'leaf') };
      section[`g${g}`] = group;
    }
    data[`s${s}`] = section;
  }
  return data;
}

function writeLocales(localesDir: string): number {
  let bytes = 0;
  for (const locale of LOCALES) {
    const dir = path.join(localesDir, locale);
    fs.mkdirSync(dir, { recursive: true });
    for (const ns of NAMESPACES) {
      const content = JSON.stringify(makeNamespace(locale, ns), null, 2);
      bytes += content.length;
      fs.writeFileSync(path.join(dir, `${ns}.json`), content);
    }
  }
  return bytes;
}

function randomLeafKey(rand: () => number, ns: string): string {
  const s = Math.floor(rand() * SECTIONS);
  const g = Math.floor(rand() * GROUPS);
  if (rand() < 0.05) return `${ns}.s${s}.g${g}.more.leaf`;
  return `${ns}.s${s}.g${g}.k${Math.floor(rand() * LEAVES)}`;
}

function buildAnalysis(): ProjectAnalysis {
  const rand = mulberry32(42);
  const routes: RouteAnalysis[] = [];
  let line = 0;
  const key = (k: string): ExtractedKey => ({ key: k, dynamic: false, line: ++line, column: 0 });

  // Page namespaces skip the dictionary-owned ones, like a real app.
  const pageNamespaces = NAMESPACES.slice(3);
  for (let i = 0; i < SCOPE_COUNT; i++) {
    const ns = pageNamespaces[i % pageNamespaces.length];
    const scope = `${ns}.page${i}`;
    const keys: ExtractedKey[] = [];
    for (let j = 0; j < 40; j++) keys.push(key(randomLeafKey(rand, ns)));
    // Cross-namespace references from shared components.
    for (let j = 0; j < 3; j++) {
      const foreign = pageNamespaces[Math.floor(rand() * pageNamespaces.length)];
      for (let m = 0; m < 4; m++) keys.push(key(randomLeafKey(rand, foreign)));
    }
    // Dictionary-owned keys (filtered out of scope bundles).
    keys.push(key(randomLeafKey(rand, NAMESPACES[0])));
    keys.push(key(randomLeafKey(rand, NAMESPACES[2])));
    // A dynamic key with a static prefix.
    keys.push({ key: `${ns}.s1.g2.\${id}`, dynamic: true, staticPrefix: `${ns}.s1.g2.`, line: ++line, column: 0 });

    const deduped = [...new Map(keys.map((k) => [k.key, k])).values()];
    const entryPoint = `/bench/src/pages/${scope.replace(/\./g, '/')}.tsx`;
    routes.push({
      entryPoint,
      routeId: scope,
      scopes: [scope],
      entryScopes: [scope],
      keys: deduped,
      files: [entryPoint],
    });
  }

  const allKeys = [...new Map(routes.flatMap((r) => r.keys).map((k) => [k.key, k])).values()];
  return { routes, availableNamespaces: [...NAMESPACES], allKeys, sharedNamespaces: [] };
}

// ---------------------------------------------------------------------------
// Instrumentation
// ---------------------------------------------------------------------------

let localesRoot = '';
let readCount = 0;
const originalReadFileSync = fs.readFileSync;
(fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
  const target = args[0];
  if (typeof target === 'string' && localesRoot && target.startsWith(localesRoot)) readCount++;
  return originalReadFileSync(...args);
}) as typeof fs.readFileSync;

interface Sample { ms: number; reads: number }

function measure(fn: () => void): Sample {
  readCount = 0;
  const start = performance.now();
  fn();
  return { ms: performance.now() - start, reads: readCount };
}

function summarize(label: string, samples: Sample[]): string {
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const reads = samples[samples.length - 1].reads;
  return `${label.padEnd(36)} min ${sorted[0].toFixed(0).padStart(6)} ms   median ${median.toFixed(0).padStart(6)} ms   locale reads ${String(reads).padStart(6)}`;
}

/** Raw and gzip byte totals of the `.json` files under `dir`. */
function jsonBytes(dir: string): { raw: number; gzip: number } {
  const total = { raw: 0, gzip: 0 };
  if (!fs.existsSync(dir)) return total;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = jsonBytes(full);
      total.raw += nested.raw;
      total.gzip += nested.gzip;
    } else if (full.endsWith('.json')) {
      const content = originalReadFileSync(full);
      total.raw += content.length;
      total.gzip += zlib.gzipSync(content).length;
    }
  }
  return total;
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-bench-build-'));
try {
  const localesDir = path.join(tmpDir, 'locales');
  const localeBytes = writeLocales(localesDir);
  localesRoot = localesDir + path.sep;
  const analysis = buildAnalysis();
  const localeFiles = LOCALES.length * NAMESPACES.length;

  console.log('vite-bundled-i18n build benchmark');
  console.log('─'.repeat(96));
  console.log(
    `${LOCALES.length} locales × ${NAMESPACES.length} namespaces × ${SECTIONS * GROUPS * (LEAVES + 1)} keys ` +
    `(${(localeBytes / 1024 / 1024).toFixed(1)} MB of locale JSON, ${localeFiles} files), ` +
    `${analysis.routes.length} scopes, ${Object.keys(DICTIONARIES).length} dictionaries, crossNamespacePacking, ${RUNS} runs`,
  );
  console.log('─'.repeat(96));

  const bundleSamples: Sample[] = [];
  const compileSamples: Sample[] = [];
  const emitSamples: Sample[] = [];
  let prettyBytes = { raw: 0, gzip: 0 };

  for (let run = 0; run < RUNS; run++) {
    const outDir = path.join(tmpDir, `out-${run}`);

    bundleSamples.push(measure(() => {
      generateBundles(analysis, {
        localesDir,
        locales: LOCALES,
        outDir: path.join(outDir, 'bundles'),
        dictionaries: DICTIONARIES,
        crossNamespacePacking: true,
      });
    }));
    prettyBytes = jsonBytes(path.join(outDir, 'bundles'));

    compileSamples.push(measure(() => {
      compileAll(analysis, {
        localesDir,
        locales: LOCALES,
        defaultLocale: DEFAULT_LOCALE,
        outDir: path.join(outDir, 'compiled'),
        dictionaries: DICTIONARIES,
        crossNamespacePacking: true,
      });
    }));

    const options: EmitI18nBuildArtifactsOptions = {
      rootDir: path.join(tmpDir, `project-${run}`),
      viteOutDir: path.join(outDir, 'vite'),
      sharedConfig: {
        localesDir,
        dictionaries: DICTIONARIES,
        bundling: { crossNamespacePacking: true },
      },
      buildConfig: {
        pages: ['src/pages/**/*.tsx'],
        locales: LOCALES,
        defaultLocale: DEFAULT_LOCALE,
        cache: false,
      },
    };
    const resolved = resolveBuildPaths(options);
    emitSamples.push(measure(() => {
      emitBundlesArtifacts(analysis, options, resolved);
    }));

    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(options.rootDir, { recursive: true, force: true });
  }

  console.log(summarize('generateBundles', bundleSamples));
  console.log(summarize('compileAll', compileSamples));
  console.log(summarize('emitBundlesArtifacts (closeBundle)', emitSamples));
  // Same bundles with `prettyBundles: false`, for the size comparison.
  const minDir = path.join(tmpDir, 'out-min');
  generateBundles(analysis, {
    localesDir,
    locales: LOCALES,
    outDir: minDir,
    dictionaries: DICTIONARIES,
    crossNamespacePacking: true,
    pretty: false,
  });
  const minBytes = jsonBytes(minDir);
  const pct = (a: number, b: number) => `${(((b - a) / a) * 100).toFixed(0)}%`;

  console.log('─'.repeat(96));
  console.log(`locale files: ${localeFiles}`);
  console.log(`JSON bundles, pretty:   ${mb(prettyBytes.raw)} raw, ${mb(prettyBytes.gzip)} gzip`);
  console.log(
    `JSON bundles, minified: ${mb(minBytes.raw)} raw (${pct(prettyBytes.raw, minBytes.raw)}), ` +
    `${mb(minBytes.gzip)} gzip (${pct(prettyBytes.gzip, minBytes.gzip)})`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
