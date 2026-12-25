import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createI18n } from '../../core/createI18n';
import { I18N_DEV_UPDATE_EVENT, type I18nDevUpdatePayload } from '../../core/runtime-env';
import type { I18nInstance, NestedTranslations } from '../../core/types';

/** What a running app shows while translations are reloaded after an edit. */

type Bundle = Record<string, NestedTranslations>;

let bundles: Record<string, Bundle | undefined>;
/** When set, responses wait until the test lets them through. */
let held: Array<() => void> | undefined;
let listen: MockInstance<typeof window.addEventListener>;

beforeEach(() => {
  held = undefined;
  listen = vi.spyOn(window, 'addEventListener');
  bundles = {
    'en/_dict/global': { shared: { ok: 'OK', old: 'Old' } },
    'en/cart': { cart: { title: 'Cart' } },
    'bg/_dict/global': { shared: { ok: 'Добре' } },
    'bg/cart': { cart: { title: 'Количка' } },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const bundle = bundles[url.replace(/^\/__i18n\/|\.json$/g, '')];
    if (held) await new Promise<void>((resolve) => { held!.push(resolve); });
    return bundle
      ? { ok: true, status: 200, json: async () => bundle }
      : { ok: false, status: 500, statusText: 'Broken JSON', json: async () => ({}) };
  }));
});

afterEach(() => {
  // An instance listens for as long as the page lives.
  for (const [event, listener] of listen.mock.calls) window.removeEventListener(event, listener as EventListener);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function startApp(locale = 'en'): Promise<I18nInstance> {
  const i18n = createI18n({
    locale,
    defaultLocale: 'en',
    supportedLocales: ['en', 'bg'],
    localesDir: '/locales',
    dictionaries: { global: { include: ['shared.*'] } },
  });
  await i18n.loadAllDictionaries('en');
  await i18n.loadScope('en', 'cart');
  return i18n;
}

function edited(update: Partial<I18nDevUpdatePayload> = {}): void {
  window.dispatchEvent(new CustomEvent(I18N_DEV_UPDATE_EVENT, {
    detail: { reason: 'locale', generatedAt: '', ...update },
  }));
}

const changed = (i18n: I18nInstance) => new Promise<void>((resolve) => {
  const stop = i18n.onResourcesChange(() => { stop(); resolve(); });
});

describe('live reload', () => {
  it('shows the edited text and drops removed keys, in one change', async () => {
    const i18n = await startApp();
    const listener = vi.fn();
    i18n.onResourcesChange(listener);

    bundles['en/_dict/global'] = { shared: { ok: 'Okay' } };
    edited();
    await vi.waitFor(() => expect(i18n.translate('en', 'shared.ok')).toBe('Okay'));
    expect(i18n.hasKey('en', 'shared.old')).toBe(false);
    expect(i18n.translate('en', 'cart.title')).toBe('Cart');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('keeps showing the current text until the new one has arrived', async () => {
    const i18n = await startApp();
    held = [];
    edited();
    await vi.waitFor(() => expect(held!.length).toBeGreaterThan(0));
    expect(i18n.translate('en', 'shared.ok')).toBe('OK');
    expect(i18n.translate('en', 'cart.title')).toBe('Cart');
    expect(i18n.isScopeLoaded('en', 'cart')).toBe(true);
  });

  it('keeps the current text when the reload fails, and recovers on the next edit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const i18n = await startApp();

    bundles['en/_dict/global'] = undefined;
    bundles['en/cart'] = { cart: { title: 'Basket' } };
    edited();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not reload')));
    expect(i18n.translate('en', 'shared.ok')).toBe('OK');
    expect(i18n.translate('en', 'cart.title')).toBe('Basket');

    bundles['en/_dict/global'] = { shared: { ok: 'Okay' } };
    edited();
    await vi.waitFor(() => expect(i18n.translate('en', 'shared.ok')).toBe('Okay'));
  });

  it('keeps translations that the app added itself', async () => {
    const i18n = await startApp();
    i18n.addResources('en', 'account', { name: 'Account' });
    edited();
    await changed(i18n);
    expect(i18n.translate('en', 'account.name')).toBe('Account');
  });

  it('keeps a scope that was loaded while the reload was running', async () => {
    const i18n = await startApp();
    bundles['en/orders'] = { orders: { title: 'Orders' }, shared: { extra: 'Extra' } };
    held = [];
    edited();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    const reloads = held;
    held = undefined;
    await i18n.loadScope('en', 'orders');
    reloads.forEach((release) => release());
    await changed(i18n);
    expect(i18n.translate('en', 'shared.extra')).toBe('Extra');
    expect(i18n.isScopeLoaded('en', 'orders')).toBe(true);
  });

  it('ends on the latest edit when responses arrive out of order', async () => {
    const i18n = await startApp();
    held = [];
    bundles['en/_dict/global'] = { shared: { ok: 'First' } };
    edited();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    const first = held.splice(0);

    bundles['en/_dict/global'] = { shared: { ok: 'Second' } };
    edited();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held.forEach((release) => release());
    await vi.waitFor(() => expect(i18n.translate('en', 'shared.ok')).toBe('Second'));

    first.forEach((release) => release());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(i18n.translate('en', 'shared.ok')).toBe('Second');
  });

  it('requests nothing for an app that has loaded nothing', async () => {
    createI18n({ locale: 'en', defaultLocale: 'en', supportedLocales: ['en'], localesDir: '/locales' })
      .addResources('en', 'account', { name: 'Account' });
    edited();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('updates a loaded locale that is not the active one', async () => {
    const i18n = await startApp();
    await i18n.changeLocale('bg');
    bundles['en/_dict/global'] = { shared: { ok: 'OK', old: 'Newer' } };
    edited({ locales: ['en'] });
    // The default locale is what missing Bulgarian texts fall back to.
    await vi.waitFor(() => expect(i18n.translate('bg', 'shared.old')).toBe('Newer'));
    expect(i18n.translate('bg', 'shared.ok')).toBe('Добре');
  });
});
