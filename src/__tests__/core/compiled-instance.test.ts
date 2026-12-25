import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../../core/createI18n';
import { createTranslations } from '../../core/getTranslations';
import type { CompiledManifestModule } from '../../core/compiled-runtime';
import type { I18nConfig } from '../../core/types';

function moduleOf(entries: Record<string, string>) {
  return async () => ({ default: new Map(Object.entries(entries)) });
}

const manifest: CompiledManifestModule = {
  dictionaries: {
    global: {
      en: moduleOf({ 'shared.ok': 'OK' }),
      bg: moduleOf({ 'shared.ok': 'Добре' }),
    },
  },
  scopes: {
    products: {
      en: moduleOf({ 'products.title': 'Products' }),
      bg: moduleOf({ 'products.title': 'Продукти' }),
    },
  },
};

function compiledConfig(overrides: Partial<I18nConfig> = {}): I18nConfig {
  return {
    locale: 'en',
    defaultLocale: 'en',
    supportedLocales: ['en', 'bg'],
    localesDir: '/locales',
    dictionaries: { global: { keys: ['shared'] } },
    compiled: { enabled: true, loadManifest: async () => manifest },
    ...overrides,
  };
}

function jsonResponse(data: unknown): Response {
  return { ok: true, status: 200, json: () => Promise.resolve(data) } as Response;
}

describe('createI18n in compiled mode', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('keeps translations when switching back to an already visited locale', async () => {
    const instance = createI18n(compiledConfig());
    await instance.loadAllDictionaries('en');
    await instance.loadScope('en', 'products');

    await instance.changeLocale('bg');
    await instance.changeLocale('en');

    expect(instance.translate('en', 'products.title')).toBe('Products');
    expect(instance.translate('en', 'shared.ok')).toBe('OK');
  });

  it('keeps translations when changing to the locale that is already active', async () => {
    const instance = createI18n(compiledConfig());
    await instance.loadScope('en', 'products');

    await instance.changeLocale('en');

    expect(instance.translate('en', 'products.title')).toBe('Products');
  });

  it('resolves resources added by hand, as server hydration does', () => {
    const instance = createI18n(compiledConfig());

    instance.addResources('en', 'shared', { ok: 'OK', form: { save: 'Save {{what}}' } });
    instance.markDictionaryLoaded('en', 'global');

    expect(instance.translate('en', 'shared.ok')).toBe('OK');
    expect(instance.translate('en', 'shared.form.save', { what: 'draft' })).toBe('Save draft');
    expect(instance.hasKey('en', 'shared.form.save')).toBe(true);
    expect(instance.getResource('en', 'shared')).toEqual({
      ok: 'OK',
      form: { save: 'Save {{what}}' },
    });
  });

  it('lets hand-added resources override a compiled module loaded earlier', async () => {
    const instance = createI18n(compiledConfig());
    await instance.loadScope('en', 'products');

    instance.addResources('en', 'products', { title: 'Our products' });

    expect(instance.translate('en', 'products.title')).toBe('Our products');
  });

  it('uses the JSON bundle when the manifest has no entry for a scope', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse({ cart: { title: 'Cart' } }));
    const instance = createI18n(compiledConfig());

    await instance.loadScope('en', 'cart');

    expect(instance.translate('en', 'cart.title')).toBe('Cart');
  });

  it('falls back to the JSON bundle when one compiled module fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse({ products: { title: 'Products' } }));
    const instance = createI18n(compiledConfig({
      compiled: {
        enabled: true,
        loadManifest: async () => ({
          ...manifest,
          scopes: { products: { en: () => Promise.reject(new SyntaxError('Invalid or unexpected token')) } },
        }),
      },
    }));

    await instance.loadScope('en', 'products');

    expect(globalThis.fetch).toHaveBeenCalledWith('/__i18n/en/products.json');
    expect(instance.translate('en', 'products.title')).toBe('Products');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('Falling back to the JSON bundle');
  });

  it('notifies resource listeners when a compiled module loads', async () => {
    const instance = createI18n(compiledConfig());
    const listener = vi.fn();
    instance.onResourcesChange(listener);

    await instance.loadScope('en', 'products');

    expect(listener).toHaveBeenCalled();
    expect(createTranslations(instance, 'en').tryGet('products.title' as never)).toBe('Products');
  });

  it('drops hand-added resources when their namespace is unloaded', () => {
    const instance = createI18n(compiledConfig());
    instance.addResources('en', 'shared', { ok: 'OK' });

    instance.unloadNamespace('en', 'shared');

    expect(instance.hasKey('en', 'shared.ok')).toBe(false);
  });
});
