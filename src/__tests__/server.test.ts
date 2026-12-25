import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerI18n } from '../server';

const baseConfig = {
  locale: 'en',
  defaultLocale: 'en',
  supportedLocales: ['en', 'bg'],
  localesDir: '/locales',
  dictionaries: {
    global: { keys: ['shared'] },
  },
} as const;

/** The scripts a page gets from the tag. */
function scriptsIn(scriptTag: string): HTMLScriptElement[] {
  const page = document.createElement('div');
  page.innerHTML = scriptTag;
  return [...page.querySelectorAll('script')];
}

const dataIn = (scriptTag: string) => JSON.parse(scriptsIn(scriptTag)[0].textContent) as {
  locale: string;
  resources: Record<string, Record<string, unknown>>;
  scopes: string[];
  dictionaries: string[];
};

describe('initServerI18n', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns translations, scriptTag, and instance', async () => {
    vi.mocked(globalThis.fetch).mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.includes('/_dict/global')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ shared: { ok: 'OK' } }),
        } as Response);
      }
      if (urlStr.includes('/products.show.json')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ products: { show: { title: 'Details' } } }),
        } as Response);
      }
      return Promise.reject(new Error(`Unexpected URL: ${urlStr}`));
    });

    const result = await initServerI18n(baseConfig, 'products.show');

    expect(result.translations.get('shared.ok')).toBe('OK');
    expect(result.translations.get('products.show.title')).toBe('Details');
    expect(result.instance.getLocale()).toBe('en');
  });

  it('scriptTag contains valid serialized resources', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ shared: { ok: 'OK' } }),
    } as Response);

    const { scriptTag } = await initServerI18n(baseConfig);

    const parsed = dataIn(scriptTag);
    expect(parsed.locale).toBe('en');
    expect(parsed.resources.shared.ok).toBe('OK');
    expect(parsed.dictionaries).toEqual(['global']);
  });

  it('serializes hydrated scope metadata when a scope is provided', async () => {
    vi.mocked(globalThis.fetch).mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.includes('/_dict/global')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ shared: { ok: 'OK' } }),
        } as Response);
      }
      if (urlStr.includes('/products.show.json')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ products: { show: { title: 'Details' } } }),
        } as Response);
      }
      return Promise.reject(new Error(`Unexpected URL: ${urlStr}`));
    });

    const { scriptTag } = await initServerI18n(baseConfig, 'products.show');
    const parsed = dataIn(scriptTag);

    expect(parsed.scopes).toEqual(['products.show']);
    expect(parsed.dictionaries).toEqual(['global']);
  });

  it('serializes keys the scope bundle packs in from other namespaces', async () => {
    vi.mocked(globalThis.fetch).mockImplementation((url) => Promise.resolve({
      ok: true,
      json: () => Promise.resolve(
        String(url).includes('/_dict/')
          ? { shared: { ok: 'OK' } }
          : { products: { show: { title: 'Details' } }, cart: { add: 'Add to cart' } },
      ),
    } as Response));

    const { scriptTag } = await initServerI18n(baseConfig, 'products.show');

    expect(dataIn(scriptTag).resources.cart).toEqual({ add: 'Add to cart' });
  });

  // Browsers don't run a script of this type, so a Content Security Policy
  // that forbids inline scripts has nothing to block.
  it('scriptTag has data in it and no code', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ shared: { ok: 'OK' } }),
    } as Response);

    const { scriptTag } = await initServerI18n(baseConfig);

    expect(scriptsIn(scriptTag).map((script) => script.type)).toEqual(['application/json']);
  });

  it('scriptTag escapes angle brackets for XSS safety', async () => {
    const xss = '</script><script>alert(1)</script><!--<script>';
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ shared: { xss } }),
    } as Response);

    const { scriptTag } = await initServerI18n(baseConfig);

    expect(dataIn(scriptTag).resources.shared.xss).toBe(xss);
    expect(scriptsIn(scriptTag)).toHaveLength(1);

    expect(scriptTag).not.toContain('</script><script>');
    expect(scriptTag).toContain('\\u003c');
  });

  it('uses custom locale when provided', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ shared: { ok: 'Добре' } }),
    } as Response);

    const result = await initServerI18n(baseConfig, undefined, 'bg');
    expect(result.translations.locale).toBe('bg');
  });

  it('works without scope (dictionaries only)', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ shared: { ok: 'OK' } }),
    } as Response);

    const result = await initServerI18n(baseConfig);
    expect(result.translations.get('shared.ok')).toBe('OK');
    expect(result.scriptTag).toContain('shared');
  });
});
