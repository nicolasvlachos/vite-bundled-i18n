import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateBundles } from '../../extractor/bundle-generator';
import { compileAll } from '../../extractor/compiler';
import { flattenNamespaceInto } from '../../extractor/locale-store';
import { flattenLocaleKeys, generateMissing, generateUnused } from '../../extractor/reports';
import { walkAll } from '../../extractor/walker';
import type { DictionaryConfig } from '../../core/types';

/**
 * Keys built from a template (`status.${state}`) ship every locale key they
 * can resolve to, and the JSON bundles and compiled modules agree on which.
 */

let root: string;
let localesDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-template-'));
  localesDir = path.join(root, 'locales');
  write('locales/en/status.json', { active: 'Active', paused: 'Paused' });
  write('locales/en/statuses.json', { all: 'All statuses' });
  write('locales/en/products.json', {
    red: { title: 'Red', body: 'Red body' },
    blue: { title: 'Blue', body: 'Blue body' },
    show: { title: 'Details' },
    showcase: { title: 'Showcase' },
  });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: unknown): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
}

function page(scope: string, body: string): void {
  write('src/pages/Page.tsx', `
    import { useI18n } from 'vite-bundled-i18n/react';
    export default function Page({ x }) { const { t, tryGet } = useI18n('${scope}'); return [${body}]; }
  `);
}

function analyze() {
  return walkAll({ pages: ['src/pages/*.tsx'], rootDir: root, localesDir, defaultLocale: 'en' });
}

interface EmitOptions {
  dictionaries?: Record<string, DictionaryConfig>;
  crossNamespacePacking?: boolean;
}

/** Sorted keys of a scope in the JSON bundle and in the compiled module. */
function emit(scope: string, options: EmitOptions = {}) {
  // One route always counts as "used by >50% of routes"; these tests are
  // about scope bundles, so the inferred shared list is cleared.
  const analysis = { ...analyze(), sharedNamespaces: [] };
  const outDir = path.join(root, 'out');
  generateBundles(analysis, { localesDir, locales: ['en'], outDir, ...options });
  compileAll(analysis, { localesDir, locales: ['en'], defaultLocale: 'en', outDir: path.join(outDir, 'compiled'), ...options });

  const json = new Map<string, string>();
  const bundle = JSON.parse(fs.readFileSync(path.join(outDir, 'en', `${scope}.json`), 'utf-8'));
  flattenNamespaceInto(json, bundle, '');
  const compiled = fs.readFileSync(path.join(outDir, 'compiled', 'en', `${scope}.js`), 'utf-8');
  const compiledMap = new Function(compiled.replace('export default m;', 'return m;'))() as Map<string, string>;
  return { json: [...json.keys()].sort(), compiled: [...compiledMap.keys()].sort() };
}

describe('template keys', () => {
  it('ships every key under a namespace-level template', () => {
    page('status', 't(`status.${x}`)');
    const expected = ['status.active', 'status.paused'];
    expect(emit('status')).toEqual({ json: expected, compiled: expected });
  });

  it('ships only the keys that fit around the variable part', () => {
    page('products', 't(`products.${x}.title`)');
    const expected = ['products.blue.title', 'products.red.title', 'products.show.title', 'products.showcase.title'];
    expect(emit('products')).toEqual({ json: expected, compiled: expected });
  });

  it('does not match a sibling that merely starts the same', () => {
    page('products', 't(`products.show.${x}`)');
    const expected = ['products.show.title'];
    expect(emit('products')).toEqual({ json: expected, compiled: expected });
  });

  it('ships concatenated keys', () => {
    page('products', "t('products.' + x + '.body')");
    const expected = ['products.blue.body', 'products.red.body'];
    expect(emit('products')).toEqual({ json: expected, compiled: expected });
  });

  it('packs template keys from other namespaces', () => {
    page('products', "t('products.show.title'), t(`status.${x}`)");
    const expected = ['products.show.title', 'status.active', 'status.paused'];
    expect(emit('products', { crossNamespacePacking: true })).toEqual({ json: expected, compiled: expected });
  });

  it('leaves template keys that a dictionary owns to the dictionary', () => {
    page('products', "t('products.show.title'), t(`status.${x}`)");
    const expected = ['products.show.title'];
    expect(emit('products', {
      crossNamespacePacking: true,
      dictionaries: { global: { include: ['status.*'] } },
    })).toEqual({ json: expected, compiled: expected });
  });

  it('includes template keys in the inferred shared bundle', () => {
    page('products', 't(`products.${x}.title`)');
    const outDir = path.join(root, 'out');
    generateBundles(analyze(), { localesDir, locales: ['en'], outDir });
    const shared = JSON.parse(fs.readFileSync(path.join(outDir, 'en', '_dict', 'products.json'), 'utf-8'));
    expect(shared).toEqual({
      red: { title: 'Red' }, blue: { title: 'Blue' }, show: { title: 'Details' }, showcase: { title: 'Showcase' },
    });
  });

  it('finds keys that only a non-default locale has', () => {
    write('locales/bg/status.json', { active: 'Активен', archived: 'Архивиран' });
    page('status', 't(`status.${x}`)');
    const outDir = path.join(root, 'out');
    generateBundles({ ...analyze(), sharedNamespaces: [] }, { localesDir, locales: ['en', 'bg'], outDir });
    expect(JSON.parse(fs.readFileSync(path.join(outDir, 'bg', 'status.json'), 'utf-8')))
      .toEqual({ status: { active: 'Активен', archived: 'Архивиран' } });
  });
});

describe('reports', () => {
  it('does not call keys unused when a template can produce them', () => {
    page('products', 't(`products.${x}.title`)');
    const unused = generateUnused(analyze(), flattenLocaleKeys(localesDir, 'en')).keys.map((entry) => entry.key);
    expect(unused).toContain('products.red.body');
    expect(unused).not.toContain('products.red.title');
  });

  it('does not call an optional key missing', () => {
    page('products', "t('products.nope'), tryGet('products.maybe')");
    const missing = generateMissing(analyze(), flattenLocaleKeys(localesDir, 'en')).keys.map((entry) => entry.key);
    expect(missing).toEqual(['products.nope']);
  });
});
