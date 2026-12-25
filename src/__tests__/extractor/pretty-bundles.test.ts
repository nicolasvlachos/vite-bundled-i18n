import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emitBundlesArtifacts, resolveBuildPaths } from '../../plugin/buildPlugin';
import type { DictionaryConfig } from '../../core/types';
import type { ProjectAnalysis } from '../../extractor/walker-types';

let tmpDir: string;
let localesDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-pretty-bundles-'));
  localesDir = path.join(tmpDir, 'locales');
  const write = (locale: string, ns: string, data: unknown) => {
    fs.mkdirSync(path.join(localesDir, locale), { recursive: true });
    fs.writeFileSync(path.join(localesDir, locale, `${ns}.json`), JSON.stringify(data));
  };
  for (const locale of ['en', 'bg']) {
    write(locale, 'shared', { ok: `${locale} OK`, nav: { home: `${locale} Home` } });
    write(locale, 'products', { index: { title: `${locale} "Products"`, empty: 'None\nyet' }, show: { title: 'Show' } });
    write(locale, 'cart', { total: 'Total: {{amount}}', items: ['one', 'two'] });
  }
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function analysis(): ProjectAnalysis {
  const keys = ['products.index.title', 'products.index.empty', 'cart.total', 'cart.items', 'shared.ok']
    .map((key, i) => ({ key, dynamic: false, line: i, column: 0 }));
  const routes = [
    { entryPoint: '/fake/a.tsx', routeId: 'a', scopes: ['products.index'], entryScopes: ['products.index'], keys, files: [] },
    { entryPoint: '/fake/b.tsx', routeId: 'b', scopes: ['cart'], entryScopes: ['cart'], keys, files: [] },
  ];
  return { routes, availableNamespaces: ['cart', 'products', 'shared'], allKeys: keys, sharedNamespaces: ['shared'] };
}

function emit(name: string, prettyBundles: boolean | undefined, dictionaries?: Record<string, DictionaryConfig>): string {
  const options = {
    rootDir: path.join(tmpDir, `project-${name}`),
    viteOutDir: path.join(tmpDir, `dist-${name}`),
    sharedConfig: { localesDir, dictionaries, bundling: { crossNamespacePacking: true } },
    buildConfig: {
      pages: [], locales: ['en', 'bg'], defaultLocale: 'en', cache: false as const,
      emitCompiled: false, prettyBundles,
    },
  };
  const resolved = resolveBuildPaths(options);
  emitBundlesArtifacts(analysis(), options, resolved);
  return resolved.assetsOutDir;
}

function bundleFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json') && entry.name !== 'scope-map.json') out.push(path.relative(dir, full));
    }
  };
  walk(dir);
  return out.sort();
}

describe.each([
  ['named dictionaries', { global: { keys: ['shared'] } } as Record<string, DictionaryConfig>],
  ['legacy shared namespaces', undefined],
])('prettyBundles (%s)', (_label, dictionaries) => {
  it('defaults to indented JSON (unchanged output)', () => {
    const defaultDir = emit('default', undefined, dictionaries);
    const prettyDir = emit('pretty', true, dictionaries);
    const files = bundleFiles(defaultDir);
    expect(files.length).toBeGreaterThan(4);
    for (const file of files) {
      const content = fs.readFileSync(path.join(defaultDir, file), 'utf-8');
      expect(content).toBe(fs.readFileSync(path.join(prettyDir, file), 'utf-8'));
      expect(content).toBe(JSON.stringify(JSON.parse(content), null, 2));
    }
  });

  it('false writes minified JSON that parses to exactly the pretty content', () => {
    const prettyDir = emit('pretty', true, dictionaries);
    const minDir = emit('min', false, dictionaries);
    const files = bundleFiles(prettyDir);
    expect(bundleFiles(minDir)).toEqual(files);
    expect(files.some((f) => f.includes('_dict'))).toBe(true);

    for (const file of files) {
      const pretty = fs.readFileSync(path.join(prettyDir, file), 'utf-8');
      const min = fs.readFileSync(path.join(minDir, file), 'utf-8');
      expect(JSON.parse(min)).toEqual(JSON.parse(pretty));
      expect(min).toBe(JSON.stringify(JSON.parse(pretty)));
      if (pretty !== '{}') expect(min.length).toBeLessThan(pretty.length);
    }
  });

  it('leaves scope-map.json indented', () => {
    const minDir = emit('min', false, dictionaries);
    const scopeMap = fs.readFileSync(path.join(minDir, 'scope-map.json'), 'utf-8');
    expect(scopeMap).toBe(JSON.stringify(JSON.parse(scopeMap), null, 2));
  });
});
