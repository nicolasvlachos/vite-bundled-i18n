import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { analyze, build, generate, installSkill, report } from '../../cli/commands';
import type { CliConfig } from '../../cli/commands';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-cli-'));

  // Create locale files
  fs.mkdirSync(path.join(tmpDir, 'locales/en'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'locales/en/shared.json'),
    JSON.stringify({
      ok: 'OK',
      cancel: 'Cancel',
      loading: 'Loading...',
    }),
  );
  fs.writeFileSync(
    path.join(tmpDir, 'locales/en/products.json'),
    JSON.stringify({
      show: { title: 'Product Details', price: 'Price: {{amount}}' },
      index: { heading: 'All Products' },
    }),
  );

  // Create source files
  fs.mkdirSync(path.join(tmpDir, 'src/pages'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src/components'), { recursive: true });

  fs.writeFileSync(
    path.join(tmpDir, 'src/components/Header.tsx'),
    `
    import { useI18n } from 'vite-bundled-i18n/react';
    export function Header() {
      const { t } = useI18n();
      return <header>{t('shared.ok', 'OK')}</header>;
    }
  `,
  );

  fs.writeFileSync(
    path.join(tmpDir, 'src/pages/ProductsPage.tsx'),
    `
    import { useI18n } from 'vite-bundled-i18n/react';
    import { Header } from '../components/Header';
    export function ProductsPage() {
      const { t, ready } = useI18n('products.index');
      if (!ready) return <div>{t('shared.loading', 'Loading...')}</div>;
      return <div><Header /><h1>{t('products.index.heading', 'All')}</h1></div>;
    }
  `,
  );
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig(overrides?: Partial<CliConfig>): CliConfig {
  return {
    pages: ['src/pages/**/*.tsx'],
    localesDir: 'locales',
    locales: ['en'],
    defaultLocale: 'en',
    rootDir: tmpDir,
    outDir: path.join(tmpDir, '.i18n'),
    typesOutPath: path.join(tmpDir, 'src/core/i18n-generated.ts'),
    ...overrides,
  };
}

describe('analyze', () => {
  it('returns project analysis with routes and keys', () => {
    const result = analyze(makeConfig());
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0].routeId).toContain('ProductsPage');
    expect(result.routes[0].keys.length).toBeGreaterThan(0);
    expect(result.availableNamespaces).toContain('shared');
    expect(result.availableNamespaces).toContain('products');
  });
});

describe('generate', () => {
  it('generates bundle files and types', () => {
    const config = makeConfig();
    generate(config);

    // Check bundles exist
    const bundleDir = path.join(config.outDir!, 'en');
    expect(fs.existsSync(bundleDir)).toBe(true);

    // Check types file exists
    expect(fs.existsSync(config.typesOutPath!)).toBe(true);
    const typesContent = fs.readFileSync(config.typesOutPath!, 'utf-8');
    expect(typesContent).toContain('I18nNestedKeys');
    expect(typesContent).toContain(`'products.index': true;`);
    expect(typesContent).not.toContain(`'ProductsPage': true;`);
  });

  it('honors dictionary ownership when generating JSON bundles', () => {
    const config = makeConfig({
      dictionaries: {
        global: { include: ['shared.*'] },
      },
    });

    generate(config);

    const scopeBundle = JSON.parse(
      fs.readFileSync(path.join(config.outDir!, 'en/products.index.json'), 'utf-8'),
    );
    const dictionaryBundle = JSON.parse(
      fs.readFileSync(path.join(config.outDir!, 'en/_dict/global.json'), 'utf-8'),
    );

    expect(scopeBundle.products).toEqual({ index: { heading: 'All Products' } });
    expect(scopeBundle.shared).toBeUndefined();
    expect(dictionaryBundle.shared).toEqual({
      ok: 'OK',
      cancel: 'Cancel',
      loading: 'Loading...',
    });
  });

  it('writes scope-map.json with page scopes and dictionaries', () => {
    const config = makeConfig({
      dictionaries: {
        global: { include: ['shared.*'] },
      },
    });

    generate(config);

    const scopeMap = JSON.parse(
      fs.readFileSync(path.join(config.outDir!, 'scope-map.json'), 'utf-8'),
    );
    expect(scopeMap.defaultLocale).toBe('en');
    expect(scopeMap.pages.ProductsPage).toEqual({
      scopes: ['products.index'],
      dictionaries: ['global'],
    });
  });
});

describe('report', () => {
  it('generates report files', () => {
    const config = makeConfig();
    report(config);

    const outDir = config.outDir!;
    expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'missing.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'unused.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'stats.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'ownership.json'))).toBe(true);

    const stats = JSON.parse(
      fs.readFileSync(path.join(outDir, 'stats.json'), 'utf-8'),
    );
    expect(stats.routes).toBe(1);
    expect(stats.totalKeysInCode).toBeGreaterThan(0);
  });
});

describe('strict-extraction report', () => {
  it('goes to the output directory by default', () => {
    analyze(makeConfig());
    expect(fs.existsSync(path.join(tmpDir, '.i18n/strict-extraction-report.json'))).toBe(true);
  });

  it('goes to `reportPath`, relative to the project root', () => {
    analyze(makeConfig({ strictExtraction: { mode: 'off', reportPath: 'reports/i18n.json' } }));
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'reports/i18n.json'), 'utf-8'))).toHaveProperty('findings');
    expect(fs.existsSync(path.join(tmpDir, '.i18n/strict-extraction-report.json'))).toBe(false);
  });
});

describe('build', () => {
  it('writes scope-map.json with page scopes and dictionaries', () => {
    const config = makeConfig({
      dictionaries: {
        global: { include: ['shared.*'] },
      },
    });

    build(config);

    const scopeMap = JSON.parse(
      fs.readFileSync(path.join(config.outDir!, 'scope-map.json'), 'utf-8'),
    );
    expect(scopeMap.defaultLocale).toBe('en');
    expect(scopeMap.pages.ProductsPage).toEqual({
      scopes: ['products.index'],
      dictionaries: ['global'],
    });
  });
});

describe('installSkill', () => {
  it('copies the packaged skill into the project skills directory by default', () => {
    const result = installSkill({ rootDir: tmpDir, quiet: true });

    expect(result.copied).toBe(true);
    expect(result.overwritten).toBe(false);
    expect(result.destinationDir).toBe(
      path.join(tmpDir, '.agents', 'skills', 'vite-bundled-i18n'),
    );
    expect(fs.existsSync(path.join(result.destinationDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(result.destinationDir, 'references', 'setup.md'))).toBe(true);
  });

  it('leaves an existing installed skill alone unless force is set', () => {
    const first = installSkill({ rootDir: tmpDir, quiet: true });
    const markerPath = path.join(first.destinationDir, 'marker.txt');
    fs.writeFileSync(markerPath, 'custom');

    const second = installSkill({ rootDir: tmpDir, quiet: true });
    expect(second.copied).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(true);

    const third = installSkill({ rootDir: tmpDir, quiet: true, force: true });
    expect(third.copied).toBe(true);
    expect(third.overwritten).toBe(true);
    expect(fs.existsSync(markerPath)).toBe(false);
  });
});
