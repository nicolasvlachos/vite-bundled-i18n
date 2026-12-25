/**
 * The compiled-output switch: one shared `compiled.enabled` feeds the build
 * (skip writing compiled modules) and the runtime (don't try to load them),
 * and a build that writes none tells the runtime so via a `null` manifest.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UserConfig } from 'vite';
import { emitI18nBuildArtifacts } from '../../plugin';
import { i18nBuildPlugin, shouldEmitCompiled } from '../../plugin/buildPlugin';
import type { I18nBuildPluginConfig } from '../../plugin/buildPlugin';
import type { I18nSharedConfig } from '../../core/config';
import { defineI18nConfig } from '../../core/config';
import { createI18n } from '../../core/createI18n';
import type { I18nConfig } from '../../core/types';

const MANIFEST_DEFINE = '__VITE_I18N_COMPILED_MANIFEST__';

function manifestDefine(shared: I18nSharedConfig, build: Partial<I18nBuildPluginConfig> = {}): unknown {
  const plugin = i18nBuildPlugin(shared, { pages: [], locales: ['en'], defaultLocale: 'en', ...build });
  const result = (plugin.config as (config: UserConfig) => UserConfig)({ base: '/build/' });
  return JSON.parse(result.define![MANIFEST_DEFINE] as string);
}

describe('shouldEmitCompiled', () => {
  it('defaults to emitting compiled modules', () => {
    expect(shouldEmitCompiled({}, {})).toBe(true);
    expect(shouldEmitCompiled({ compiled: { enabled: 'auto' } }, {})).toBe(true);
    expect(shouldEmitCompiled({ compiled: { enabled: true } }, {})).toBe(true);
  });

  it('skips them when the shared config disables compiled mode', () => {
    expect(shouldEmitCompiled({ compiled: { enabled: false } }, {})).toBe(false);
  });

  it('lets emitCompiled override the shared config either way', () => {
    expect(shouldEmitCompiled({ compiled: { enabled: false } }, { emitCompiled: true })).toBe(true);
    expect(shouldEmitCompiled({}, { emitCompiled: false })).toBe(false);
    expect(shouldEmitCompiled({ compiled: { enabled: true } }, { emitCompiled: false })).toBe(false);
  });
});

describe('build plugin manifest define', () => {
  it('injects the manifest URL when compiled modules are written', () => {
    expect(manifestDefine({ localesDir: 'locales' })).toBe('/build/__i18n/compiled/manifest.js');
    expect(manifestDefine(
      { localesDir: 'locales', compiled: { enabled: false } },
      { emitCompiled: true },
    )).toBe('/build/__i18n/compiled/manifest.js');
  });

  it('injects null when emitCompiled is false', () => {
    expect(manifestDefine({ localesDir: 'locales' }, { emitCompiled: false })).toBeNull();
  });

  it('injects null when the shared config disables compiled mode', () => {
    expect(manifestDefine({ localesDir: 'locales', compiled: { enabled: false } })).toBeNull();
  });
});

describe('emitI18nBuildArtifacts with the shared switch', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-compiled-switch-'));
    fs.mkdirSync(path.join(tmpDir, 'locales/en'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'locales/en/products.json'), JSON.stringify({ index: { heading: 'All' } }));
    fs.mkdirSync(path.join(tmpDir, 'src/pages'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src/pages/ProductsPage.tsx'),
      `
        import { useI18n } from 'vite-bundled-i18n/react';
        export function ProductsPage() {
          const { t } = useI18n('products.index');
          return <h1>{t('products.index.heading')}</h1>;
        }
      `,
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function emit(sharedConfig: Partial<I18nSharedConfig>, buildConfig: Partial<I18nBuildPluginConfig> = {}) {
    return emitI18nBuildArtifacts({
      rootDir: tmpDir,
      viteOutDir: path.join(tmpDir, 'dist'),
      sharedConfig: { localesDir: 'locales', ...sharedConfig },
      buildConfig: {
        pages: ['src/pages/**/*.tsx'],
        locales: ['en'],
        defaultLocale: 'en',
        cache: false,
        ...buildConfig,
      },
    });
  }

  const compiledDir = () => path.join(tmpDir, 'dist', '__i18n', 'compiled');
  const jsonBundle = () => path.join(tmpDir, 'dist', '__i18n', 'en', 'products.index.json');

  it('skips compiled output when shared compiled.enabled is false', () => {
    const result = emit({ compiled: { enabled: false } });
    expect(result.compiledOutDir).toBeUndefined();
    expect(fs.existsSync(compiledDir())).toBe(false);
    expect(fs.existsSync(jsonBundle())).toBe(true);
  });

  it('still writes compiled output when emitCompiled: true forces it', () => {
    const result = emit({ compiled: { enabled: false } }, { emitCompiled: true });
    expect(result.compiledOutDir).toBe(compiledDir());
    expect(fs.existsSync(path.join(compiledDir(), 'manifest.js'))).toBe(true);
  });

  it('writes compiled output by default', () => {
    emit({});
    expect(fs.existsSync(path.join(compiledDir(), 'manifest.js'))).toBe(true);
  });
});

describe('runtime with a build that wrote no compiled modules', () => {
  const originalFetch = globalThis.fetch;
  type RuntimeGlobals = typeof globalThis & {
    __VITE_I18N_DEV__?: boolean;
    __VITE_I18N_COMPILED_MANIFEST__?: string | null;
  };
  const g = globalThis as RuntimeGlobals;

  const baseConfig: I18nConfig = {
    locale: 'en',
    defaultLocale: 'en',
    supportedLocales: ['en'],
    localesDir: '/locales',
    dictionaries: { global: { keys: ['shared'] } },
  };

  beforeEach(() => {
    // Behave like a production bundle: no dev flag, no test-env shortcut.
    g.__VITE_I18N_DEV__ = false;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ shared: { ok: 'OK' } }),
    } as Response);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete g.__VITE_I18N_DEV__;
    delete g.__VITE_I18N_COMPILED_MANIFEST__;
    vi.restoreAllMocks();
  });

  const manifestWarnings = (warn: ReturnType<typeof vi.spyOn>) =>
    warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes('compiled manifest'));

  it('control: an injected URL makes unset compiled.enabled try the manifest', async () => {
    g.__VITE_I18N_COMPILED_MANIFEST__ = '/__i18n/compiled/missing-manifest.js';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const instance = createI18n(baseConfig);
    await instance.loadDictionary('en', 'global');

    expect(manifestWarnings(warn)).toHaveLength(1);
    expect(instance.translate('en', 'shared.ok')).toBe('OK');
  });

  it('fetches JSON without touching a manifest when compiled.enabled is unset', async () => {
    g.__VITE_I18N_COMPILED_MANIFEST__ = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const instance = createI18n(baseConfig);
    await instance.loadDictionary('en', 'global');

    expect(manifestWarnings(warn)).toHaveLength(0);
    expect(globalThis.fetch).toHaveBeenCalledWith('/__i18n/en/_dict/global.json');
    expect(instance.translate('en', 'shared.ok')).toBe('OK');
  });

  it("does the same for 'auto' and for a publicBase-derived manifest URL", async () => {
    g.__VITE_I18N_COMPILED_MANIFEST__ = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const instance = createI18n({
      ...baseConfig,
      publicBase: 'https://cdn.example.test/__i18n',
      compiled: { enabled: 'auto' },
    });
    await instance.loadDictionary('en', 'global');

    expect(manifestWarnings(warn)).toHaveLength(0);
    expect(globalThis.fetch).toHaveBeenCalledWith('https://cdn.example.test/__i18n/en/_dict/global.json');
  });

  it('does the same when URLs come from resolveUrl', async () => {
    g.__VITE_I18N_COMPILED_MANIFEST__ = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resolveUrl = vi.fn((locale: string, type: string, name: string) =>
      type === 'manifest' ? '/custom/compiled/manifest.js' : `/custom/${locale}/${type}/${name}.json`);

    const instance = createI18n({ ...baseConfig, resolveUrl });
    await instance.loadDictionary('en', 'global');

    expect(manifestWarnings(warn)).toHaveLength(0);
    expect(globalThis.fetch).toHaveBeenCalledWith('/custom/en/dictionary/global.json');
  });

  it('still honours an explicit compiled.enabled: true', async () => {
    g.__VITE_I18N_COMPILED_MANIFEST__ = null;
    const loadManifest = vi.fn(async () => ({
      scopes: {},
      dictionaries: {
        global: { en: async () => ({ default: new Map([['shared.ok', 'Compiled OK']]) }) },
      },
    }));

    const instance = createI18n({ ...baseConfig, compiled: { enabled: true, loadManifest } });
    await instance.loadDictionary('en', 'global');

    expect(loadManifest).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(instance.translate('en', 'shared.ok')).toBe('Compiled OK');
  });

  it('takes compiled.enabled from a spread shared config', async () => {
    const shared = defineI18nConfig({ localesDir: 'locales', compiled: { enabled: false } });
    // Even with a manifest URL injected, the shared switch keeps the runtime on JSON.
    g.__VITE_I18N_COMPILED_MANIFEST__ = '/__i18n/compiled/missing-manifest.js';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const instance = createI18n({
      ...shared,
      localesDir: '/locales',
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      dictionaries: { global: { keys: ['shared'] } },
    });
    await instance.loadDictionary('en', 'global');

    expect(manifestWarnings(warn)).toHaveLength(0);
    expect(globalThis.fetch).toHaveBeenCalledWith('/__i18n/en/_dict/global.json');
  });
});

describe('defineI18nConfig compiled validation', () => {
  it('accepts true, false and auto', () => {
    for (const enabled of [true, false, 'auto'] as const) {
      expect(defineI18nConfig({ localesDir: 'locales', compiled: { enabled } }).compiled?.enabled).toBe(enabled);
    }
  });

  it('rejects other values', () => {
    expect(() => defineI18nConfig({
      localesDir: 'locales',
      compiled: { enabled: 'yes' as unknown as boolean },
    })).toThrow(/compiled\.enabled must be true, false or 'auto'/);
  });
});
