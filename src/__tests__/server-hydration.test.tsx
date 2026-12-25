import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h } from 'vue';
import { createI18n } from '../core/createI18n';
import type { I18nInstance } from '../core/types';
import { I18nProvider } from '../react/I18nProvider';
import { useI18n } from '../react/useI18n';
import { initServerI18n } from '../server';
import { createI18nPlugin, useI18n as useVueI18n } from '../vue';

/** From the server's `scriptTag` to the first render in the browser. */

const config = {
  locale: 'en',
  defaultLocale: 'en',
  supportedLocales: ['en'],
  localesDir: '/locales',
  dictionaries: { global: { keys: ['shared'] } },
};

const page = window as Window & { __I18N_RESOURCES__?: unknown };

function serve(title: string): void {
  globalThis.fetch = vi.fn((url) => Promise.resolve({
    ok: true,
    json: () => Promise.resolve(String(url).includes('/_dict/') ? { shared: { ok: 'OK' } } : { cart: { title } }),
  } as Response));
}

/** What the server adds to the HTML of the cart page. */
async function serverTag(title = 'Your cart'): Promise<string> {
  serve(title);
  const { scriptTag } = await initServerI18n(config, 'cart');
  // From here on, a request would mean that the page didn't use the data.
  globalThis.fetch = vi.fn(() => Promise.reject(new Error('offline')));
  return scriptTag;
}

function renderReact(instance: I18nInstance): string | null {
  function Cart() {
    const { t, ready } = useI18n('cart');
    return <h1>{ready ? t('cart.title') : 'loading'}</h1>;
  }
  cleanup();
  render(<I18nProvider instance={instance} fallback={<h1>loading</h1>}><Cart /></I18nProvider>);
  return screen.getByRole('heading').textContent;
}

function renderVue(instance: I18nInstance): string | null {
  const Cart = defineComponent(() => {
    const { t, ready } = useVueI18n('cart');
    return () => h('h1', ready.value ? t('cart.title') : 'loading');
  });
  const root = document.createElement('div');
  createApp(Cart).use(createI18nPlugin(instance)).mount(root);
  return root.textContent;
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

afterEach(async () => {
  await act(async () => {});
  delete page.__I18N_RESOURCES__;
  globalThis.fetch = originalFetch;
});

describe.each([
  ['React', renderReact],
  ['Vue', renderVue],
])('hydration from the scriptTag in %s', (_name, renderCart) => {
  it('shows the translations at once, without a request', async () => {
    document.body.innerHTML = await serverTag();
    expect(renderCart(createI18n(config))).toBe('Your cart');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(page.__I18N_RESOURCES__).toBeUndefined();
  });

  // React compares the page with what it renders, so the tag has to stay as it is.
  it('leaves the page as the server sent it', async () => {
    document.body.innerHTML = await serverTag();
    const script = document.querySelector('script')!;
    const sent = script.outerHTML;
    renderCart(createI18n(config));
    expect(script.isConnected).toBe(true);
    expect(script.outerHTML).toBe(sent);
  });

  it('uses the data once', async () => {
    document.body.innerHTML = await serverTag();
    renderCart(createI18n(config));
    expect(renderCart(createI18n(config))).toBe('loading');
  });

  // Turbo and similar libraries replace the body without loading the app again.
  it('uses the data of the next page', async () => {
    document.body.innerHTML = await serverTag();
    renderCart(createI18n(config));
    cleanup();
    document.body.innerHTML = await serverTag('Your basket');
    expect(renderCart(createI18n(config))).toBe('Your basket');
  });

  it('uses the last one if the page has several', async () => {
    document.body.innerHTML = await serverTag('Old') + await serverTag('New');
    expect(renderCart(createI18n(config))).toBe('New');
    expect(renderCart(createI18n(config))).toBe('loading');
  });

  // An async script can run while the browser is still receiving the page.
  it('waits for the rest of a tag that has only arrived in part', async () => {
    document.body.innerHTML = await serverTag();
    const script = document.querySelector('script')!;
    const data = script.textContent;
    script.textContent = data.slice(0, 20);
    expect(renderCart(createI18n(config))).toBe('loading');
    script.textContent = data;
    expect(renderCart(createI18n(config))).toBe('Your cart');
  });
});

describe('window.__I18N_RESOURCES__', () => {
  // `scriptTag` used to set it, and apps without React or Vue read it.
  it('is there once the package is imported', async () => {
    document.body.innerHTML = await serverTag();
    vi.resetModules();
    await import('../core/createI18n');
    expect(page.__I18N_RESOURCES__).toEqual({
      locale: 'en',
      resources: { shared: { ok: 'OK' }, cart: { title: 'Your cart' } },
      scopes: ['cart'],
      dictionaries: ['global'],
    });
  });

  it('is not replaced if the page sets it itself', async () => {
    document.body.innerHTML = await serverTag();
    page.__I18N_RESOURCES__ = { locale: 'en', resources: {} };
    vi.resetModules();
    await import('../core/createI18n');
    expect(page.__I18N_RESOURCES__).toEqual({ locale: 'en', resources: {} });
  });

  it('stays unset on a page without server data', async () => {
    vi.resetModules();
    await import('../core/createI18n');
    expect('__I18N_RESOURCES__' in page).toBe(false);
  });
});
