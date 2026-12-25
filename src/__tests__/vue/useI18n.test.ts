import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createApp, defineComponent, h, nextTick } from 'vue';
import { createI18n } from '../../core/createI18n';
import { createI18nPlugin, useI18n } from '../../vue';
import type { I18nConfig, I18nInstance, RuntimeCacheConfig } from '../../core/types';

const originalFetch = globalThis.fetch;

function mockFetch() {
  globalThis.fetch = vi.fn().mockImplementation((url: string) => {
    const urlStr = String(url);
    if (urlStr.includes('/_dict/global')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ shared: { ok: 'OK', cancel: 'Cancel' } }),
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
}

function mountWithPlugin(instance: I18nInstance, setup: () => Record<string, unknown>) {
  const results: Record<string, unknown> = {};
  const TestComponent = defineComponent({
    setup() {
      const setupResult = setup();
      Object.assign(results, setupResult);
      return () => h('div');
    },
  });

  const app = createApp(TestComponent);
  app.use(createI18nPlugin(instance));

  const root = document.createElement('div');
  app.mount(root);

  return { results, app, root };
}

describe('useI18n', () => {
  beforeEach(() => {
    mockFetch();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('throws when used without plugin', () => {
    const TestComponent = defineComponent({
      setup() {
        useI18n();
        return () => h('div');
      },
    });

    const app = createApp(TestComponent);
    const root = document.createElement('div');

    // Vue wraps setup errors — check for our message in the console
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => app.mount(root)).toThrow();
    consoleSpy.mockRestore();
  });

  it('returns t function and locale', () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });
    instance.addResources('en', 'shared', { ok: 'OK' });

    const { results } = mountWithPlugin(instance, () => {
      const { t, locale } = useI18n();
      return { t, locale: locale.value };
    });

    expect(results.locale).toBe('en');
    expect(typeof results.t).toBe('function');
  });

  it('t() resolves keys from loaded resources', () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });
    instance.addResources('en', 'shared', { ok: 'OK', cancel: 'Cancel' });

    let tFn: ((key: string) => string) | undefined;
    mountWithPlugin(instance, () => {
      const { t } = useI18n();
      tFn = t as (key: string) => string;
      return {};
    });

    expect(tFn!('shared.ok')).toBe('OK');
    expect(tFn!('shared.cancel')).toBe('Cancel');
  });

  it('ready is true when no scope provided and no dictionaries', () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });

    let readyVal: boolean | undefined;
    mountWithPlugin(instance, () => {
      const { ready } = useI18n();
      readyVal = ready.value;
      return {};
    });

    expect(readyVal).toBe(true);
  });

  it('scope loading with async fetch — ready starts false and becomes true after scope loads', async () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });

    // Use a container object so we can observe the ref after mount
    const captured: { ready?: ReturnType<typeof ref<boolean>> } = {};

    mountWithPlugin(instance, () => {
      const { ready } = useI18n('products.show');
      captured.ready = ready;
      return {};
    });

    // Immediately after mount (before onMounted async resolves) ready should be false
    expect(captured.ready!.value).toBe(false);

    // Wait for fetch promise to resolve and Vue to process updates
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();

    expect(captured.ready!.value).toBe(true);

    // Verify fetch was called with the scope URL
    const fetchCalls = (vi.mocked(globalThis.fetch) as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => String(c[0]),
    );
    expect(fetchCalls.some((url) => url.includes('/products.show.json'))).toBe(true);
  });

  it('dictionary loading — dictionaries are fetched and translations become available', async () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
      dictionaries: {
        global: { keys: ['shared'] },
      },
    });

    let tFn: ((key: string, fallback?: string) => string) | undefined;
    const captured: { ready?: ReturnType<typeof ref<boolean>> } = {};

    mountWithPlugin(instance, () => {
      const { t, ready } = useI18n();
      tFn = t as (key: string, fallback?: string) => string;
      captured.ready = ready;
      return {};
    });

    // Before dictionaries load, ready is false
    expect(captured.ready!.value).toBe(false);

    // Wait for dictionary fetch to resolve
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();

    expect(captured.ready!.value).toBe(true);

    // Translation should now be available from the mocked dictionary response
    expect(tFn!('shared.ok')).toBe('OK');
    expect(tFn!('shared.cancel')).toBe('Cancel');

    const fetchCalls = (vi.mocked(globalThis.fetch) as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => String(c[0]),
    );
    expect(fetchCalls.some((url) => url.includes('/_dict/global'))).toBe(true);
  });

  it('multiple t() calls resolve different namespaces after loading dictionaries and scope', async () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
      dictionaries: {
        global: { keys: ['shared'] },
      },
    });

    let tFn: ((key: string, fallback?: string) => string) | undefined;
    const captured: { ready?: ReturnType<typeof ref<boolean>> } = {};

    mountWithPlugin(instance, () => {
      const { t, ready } = useI18n('products.show');
      tFn = t as (key: string, fallback?: string) => string;
      captured.ready = ready;
      return {};
    });

    await new Promise((r) => setTimeout(r, 0));
    await nextTick();

    expect(captured.ready!.value).toBe(true);

    // Dictionary namespace
    expect(tFn!('shared.ok')).toBe('OK');
    // Scope namespace
    expect(tFn!('products.show.title')).toBe('Details');
  });

  it('tryGet returns undefined for missing keys', () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });
    instance.addResources('en', 'shared', { ok: 'OK' });

    let tryGetFn: ((key: string) => string | undefined) | undefined;
    mountWithPlugin(instance, () => {
      const { tryGet } = useI18n();
      tryGetFn = tryGet as (key: string) => string | undefined;
      return {};
    });

    expect(tryGetFn!('shared.nonexistent')).toBeUndefined();
    expect(tryGetFn!('missing.key')).toBeUndefined();
    // Existing key should still resolve
    expect(tryGetFn!('shared.ok')).toBe('OK');
  });

  it('require throws for missing keys', () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });
    instance.addResources('en', 'shared', { ok: 'OK' });

    let requireFn: ((key: string) => string) | undefined;
    mountWithPlugin(instance, () => {
      const { require: req } = useI18n();
      requireFn = req as (key: string) => string;
      return {};
    });

    expect(() => requireFn!('shared.nonexistent')).toThrow(
      /Missing required translation key/,
    );
    // Existing key should not throw
    expect(() => requireFn!('shared.ok')).not.toThrow();
    expect(requireFn!('shared.ok')).toBe('OK');
  });

  it('has/exists returns true for loaded keys and false for missing keys', () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });
    instance.addResources('en', 'shared', { ok: 'OK', cancel: 'Cancel' });

    let hasFn: ((key: string) => boolean) | undefined;
    let existsFn: ((key: string) => boolean) | undefined;
    mountWithPlugin(instance, () => {
      const { has, exists } = useI18n();
      hasFn = has;
      existsFn = exists;
      return {};
    });

    expect(hasFn!('shared.ok')).toBe(true);
    expect(hasFn!('shared.cancel')).toBe(true);
    expect(hasFn!('shared.missing')).toBe(false);
    expect(hasFn!('nonexistent.key')).toBe(false);

    // exists is an alias for has
    expect(existsFn!('shared.ok')).toBe(true);
    expect(existsFn!('shared.missing')).toBe(false);
  });

  it('exposes t.dynamic so runtime-computed keys resolve in Vue components', () => {
    const instance = createI18n({
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      localesDir: '/locales',
    });
    instance.addResources('en', 'status', {
      active: 'Active',
      pending: 'Pending',
    });

    let dynamicFn: ((key: string) => string) | undefined;
    mountWithPlugin(instance, () => {
      const { t } = useI18n();
      dynamicFn = t.dynamic;
      return {};
    });

    expect(typeof dynamicFn).toBe('function');
    const state = 'active';
    expect(dynamicFn!(`status.${state}`)).toBe('Active');
    expect(dynamicFn!('status.missing', 'Unknown')).toBe('Unknown');
  });

  describe('templates that only call helper functions', () => {
    function mountTemplate(instance: I18nInstance, scope: string | undefined, text: (i18n: ReturnType<typeof useI18n>) => string) {
      let renders = 0;
      const app = createApp(defineComponent({
        setup() {
          const i18n = useI18n(scope);
          return () => {
            renders += 1;
            return h('div', text(i18n));
          };
        },
      }));
      app.use(createI18nPlugin(instance));
      const root = document.createElement('div');
      app.mount(root);
      return { root, app, renders: () => renders };
    }

    async function settle() {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await nextTick();
    }

    function createInstance() {
      return createI18n({
        locale: 'en',
        defaultLocale: 'en',
        supportedLocales: ['en', 'bg'],
        localesDir: '/locales',
        dictionaries: { global: { keys: ['shared'] } },
      });
    }

    it('shows the translation once dictionaries have loaded', async () => {
      const { root } = mountTemplate(createInstance(), undefined, ({ t }) => t('shared.ok'));
      expect(root.textContent).toBe('shared.ok');

      await settle();

      expect(root.textContent).toBe('OK');
    });

    it('shows the translation once the page scope has loaded', async () => {
      const { root } = mountTemplate(createInstance(), 'products.show', ({ t }) => t.dynamic('products.show.title'));

      await settle();

      expect(root.textContent).toBe('Details');
    });

    it('refreshes has(), tryGet() and t.dynamic()', async () => {
      const { root } = mountTemplate(createInstance(), undefined, ({ has, tryGet, t }) =>
        [has('shared.ok'), tryGet('shared.ok') ?? '-', t.dynamic('shared.ok')].join(' '));
      expect(root.textContent).toBe('false - shared.ok');

      await settle();

      expect(root.textContent).toBe('true OK OK');
    });

    it('does not re-render for translations it does not show', async () => {
      const instance = createInstance();
      const { root, renders } = mountTemplate(instance, undefined, ({ t }) => t('shared.ok'));
      await settle();
      const before = renders();

      instance.addResources('en', 'cart', { title: 'Cart' });
      await settle();

      expect(root.textContent).toBe('OK');
      expect(renders()).toBe(before);
    });
  });
});

describe('useI18n with cache limits', () => {
  let requests: string[];
  let shown: string[];
  let root: HTMLElement;

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeEach(() => {
    requests = [];
    shown = [];
    globalThis.fetch = vi.fn(async (url) => {
      const [, locale, file] = /\/(en|bg)\/(?:_dict\/)?(\w+)\.json$/.exec(String(url))!;
      const name = file === 'core' ? 'shared' : file;
      requests.push(`${locale}/${name}`);
      await wait(name === 'cart' ? 2 : 6);
      const texts = { title: `${locale} ${name}`, ...(locale === 'en' ? { onlyEn: `${name} in English` } : {}) };
      return { ok: true, status: 200, json: async () => ({ [name]: texts }) } as Response;
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Mounts a page per scope, and remembers everything it ever showed. */
  async function show(
    limits: RuntimeCacheConfig,
    scopes: string[],
    key = 'title',
    dictionaries?: I18nConfig['dictionaries'],
  ) {
    const i18n = createI18n({
      dictionaries,
      locale: 'en',
      defaultLocale: 'en',
      supportedLocales: ['en', 'bg'],
      localesDir: '/locales',
      cache: { runtime: { eviction: 'lru', ...limits } },
    });
    const Page = defineComponent({
      props: { scope: { type: String, required: true } },
      setup(props) {
        const { t, ready } = useI18n(props.scope);
        return () => h('p', ready.value ? t.dynamic(`${props.scope}.${key}`) : 'loading');
      },
    });
    root = document.createElement('div');
    const app = createApp(() => scopes.map((scope) => h(Page, { scope })));
    app.use(createI18nPlugin(i18n));
    app.mount(root);
    await wait(30);
    new MutationObserver(() => shown.push(root.textContent!)).observe(root, {
      childList: true, characterData: true, subtree: true,
    });
    return i18n;
  }

  it.each([
    ['maxLocales', { maxLocales: 1 }],
    ['maxNamespaces', { maxNamespaces: 2 }],
  ])('switches the language without a detour when %s fits only one', async (_name, limits) => {
    const i18n = await show(limits, ['cart', 'products']);
    expect(root.textContent).toBe('en carten products');

    await i18n.changeLocale('bg');
    await wait(30);

    expect(shown).toEqual(['bg cartbg products']);
    expect(requests).toEqual(['en/cart', 'en/products', 'bg/cart', 'bg/products']);
    // The old language isn't on screen anymore, so the limit holds again.
    expect(i18n.getLoadedNamespaces('en')).toEqual([]);
  });

  it('keeps dictionaries that are not pinned, which pages wait for', async () => {
    await show(
      { maxNamespaces: 1, pinDictionaries: false },
      ['cart', 'products'],
      'title',
      { core: { keys: ['shared'] } },
    );

    expect(root.textContent).toBe('en carten products');
    expect([...requests].sort()).toEqual(['en/cart', 'en/products', 'en/shared']);
  });

  it('does not keep the default language for a key that is missing there too', async () => {
    const i18n = await show({ maxLocales: 1 }, ['cart'], 'nowhere');

    await i18n.changeLocale('bg');
    await wait(30);

    expect(root.textContent).toBe('cart.nowhere');
    expect(i18n.getLoadedNamespaces('en')).toEqual([]);
  });

  it('keeps the default language while it fills in for a missing text', async () => {
    const i18n = await show({ maxLocales: 1 }, ['cart'], 'onlyEn');

    await i18n.changeLocale('bg');
    await wait(30);

    expect(root.textContent).toBe('cart in English');
    expect(i18n.getLoadedNamespaces('en')).toEqual(['cart']);
  });
});
