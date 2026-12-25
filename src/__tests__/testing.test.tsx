import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createApp, h, nextTick } from 'vue';
import { createI18nTestPlugin, createTestI18n, I18nTestProvider } from '../testing';
import { getTranslations } from '../core/getTranslations';
import { I18nBoundary } from '../react/I18nBoundary';
import { I18nProvider } from '../react/I18nProvider';
import { useI18n } from '../react/useI18n';
import { useGate } from '../react/useGate';
import * as vueAdapter from '../vue';

describe('createTestI18n', () => {
  it('creates a ready-by-default instance with seeded translations', () => {
    const i18n = createTestI18n({
      translations: {
        shared: { ok: 'OK' },
        products: { show: { title: 'Details' } },
      },
    });

    expect(i18n.translate('en', 'shared.ok')).toBe('OK');
    expect(i18n.translate('en', 'products.show.title')).toBe('Details');
    expect(i18n.gate.ready).toBe(true);
  });

  it('honors custom locale / defaultLocale / supportedLocales', () => {
    const i18n = createTestI18n({
      locale: 'bg',
      defaultLocale: 'en',
      supportedLocales: ['en', 'bg'],
      translations: { shared: { ok: 'Добре' } },
    });
    expect(i18n.getLocale()).toBe('bg');
    expect(i18n.config.defaultLocale).toBe('en');
    expect(i18n.config.supportedLocales).toEqual(['en', 'bg']);
  });

  it('passthroughMissing=false throws on missing keys', () => {
    const i18n = createTestI18n({
      translations: { shared: { ok: 'OK' } },
      passthroughMissing: false,
    });
    expect(() => i18n.translate('en', 'nonexistent.key')).toThrow(
      /Missing translation for "nonexistent\.key"/,
    );
  });

  it('passthroughMissing=false still honors explicit fallbacks', () => {
    const i18n = createTestI18n({
      translations: { shared: { ok: 'OK' } },
      passthroughMissing: false,
    });
    expect(i18n.translate('en', 'nonexistent.key', undefined, 'Fallback')).toBe('Fallback');
  });

  it('default passthroughMissing=true degrades to the key string', () => {
    const i18n = createTestI18n({ translations: { shared: { ok: 'OK' } } });
    expect(i18n.translate('en', 'nonexistent.key')).toBe('nonexistent.key');
  });
});

describe('I18nTestProvider', () => {
  it('mounts the context with dictsReady=true so consumers render immediately', () => {
    const i18n = createTestI18n({ translations: { shared: { greet: 'Hello' } } });

    function Probe() {
      const { t, ready } = useI18n();
      return (
        <>
          <span data-testid="ready">{String(ready)}</span>
          <span data-testid="text">{t('shared.greet', 'Hello')}</span>
        </>
      );
    }

    render(
      <I18nTestProvider instance={i18n}>
        <Probe />
      </I18nTestProvider>,
    );

    expect(screen.getByTestId('ready').textContent).toBe('true');
    expect(screen.getByTestId('text').textContent).toBe('Hello');
  });

  it('exposes the gate to useGate consumers', () => {
    const i18n = createTestI18n({ translations: {} });

    function Probe() {
      const { ready, pendingCount } = useGate();
      return (
        <>
          <span data-testid="gate-ready">{String(ready)}</span>
          <span data-testid="gate-count">{String(pendingCount)}</span>
        </>
      );
    }

    render(
      <I18nTestProvider instance={i18n}>
        <Probe />
      </I18nTestProvider>,
    );

    expect(screen.getByTestId('gate-ready').textContent).toBe('true');
    expect(screen.getByTestId('gate-count').textContent).toBe('0');
  });
});

describe('scopes', () => {
  const fetchMock = vi.fn(() => Promise.reject(new Error('A test instance made a request')));

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  const seeded = () => createTestI18n({
    supportedLocales: ['en', 'bg'],
    translations: { products: { show: { title: 'Details' } } },
  });

  /** Renders `<ready>:<title>`, and keeps every version it rendered. */
  function createPage(scope: string) {
    const rendered: string[] = [];
    function Page() {
      const { t, ready } = useI18n(scope);
      rendered.push(`${ready}:${t.dynamic('products.show.title', 'Fallback')}`);
      return <p data-testid="page">{rendered.at(-1)}</p>;
    }
    return { Page, rendered };
  }

  it('is ready on the first render of a React component with its own scope', async () => {
    const { Page, rendered } = createPage('products.show');
    await act(async () => {
      render(<I18nTestProvider instance={seeded()}><Page /></I18nTestProvider>);
    });
    expect(rendered[0]).toBe('true:Details');
    expect(new Set(rendered).size).toBe(1);
  });

  it('is ready for a scope without any seeded translations', async () => {
    const { Page, rendered } = createPage('products.show');
    await act(async () => {
      render(<I18nTestProvider instance={createTestI18n({ translations: {} })}><Page /></I18nTestProvider>);
    });
    expect(rendered[0]).toBe('true:Fallback');
  });

  it('renders the children of I18nBoundary right away', () => {
    render(
      <I18nTestProvider instance={seeded()}>
        <I18nBoundary scope="products.show" fallback="Loading">Content</I18nBoundary>
      </I18nTestProvider>,
    );
    expect(document.body.textContent).toContain('Content');
    expect(document.body.textContent).not.toContain('Loading');
  });

  it('works with the scope of the production I18nProvider', async () => {
    const { Page } = createPage('products.show');
    await act(async () => {
      render(<I18nProvider instance={seeded()} scope="products.show"><Page /></I18nProvider>);
    });
    expect(screen.getByTestId('page').textContent).toBe('true:Details');
  });

  it('is ready on the first render of a Vue component with its own scope', async () => {
    const instance = seeded();
    const gate = vi.fn();
    instance.gate.subscribe(gate);
    const rendered: string[] = [];
    const app = createApp({
      setup() {
        const { t, ready } = vueAdapter.useI18n('products.show');
        return () => {
          rendered.push(`${ready.value}:${t('products.show.title')}`);
          return h('p', rendered.at(-1));
        };
      },
    });
    app.use(createI18nTestPlugin(instance)).mount(document.createElement('div'));
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve));
    app.unmount();

    expect(rendered[0]).toBe('true:Details');
    expect(new Set(rendered).size).toBe(1);
    expect(gate).not.toHaveBeenCalled();
  });

  it('stays ready when the language changes', async () => {
    const instance = seeded();
    instance.addResources('bg', 'products', { show: { title: 'Детайли' } });
    // What tests had to do before.
    instance.markScopeLoaded('en', 'products.show');
    const { Page, rendered } = createPage('products.show');
    render(<I18nTestProvider instance={instance}><Page /></I18nTestProvider>);
    await act(() => instance.changeLocale('bg'));

    expect(rendered.at(-1)).toBe('true:Детайли');
    expect(rendered.every((page) => page.startsWith('true:'))).toBe(true);
  });

  it('loads scopes and namespaces without a request', async () => {
    const instance = seeded();
    await instance.loadScope('en', 'products.show');
    await instance.loadScope('en', 'cart');
    await instance.loadNamespaces('en', ['cart']);
    const { t } = await getTranslations(instance, 'products.show');

    expect(t('products.show.title')).toBe('Details');
    expect(instance.getLoadedScopes('en')).toEqual(['cart', 'products.show']);
    expect(instance.getLoadedScopes('bg')).toEqual([]);
  });

  it('can still show the loading state', async () => {
    const instance = seeded();
    vi.spyOn(instance, 'isScopeLoaded').mockReturnValue(false);
    await act(async () => {
      render(
        <I18nTestProvider instance={instance}>
          <I18nBoundary scope="products.show" fallback="Loading">Content</I18nBoundary>
        </I18nTestProvider>,
      );
    });
    expect(document.body.textContent).toContain('Loading');
    expect(document.body.textContent).not.toContain('Content');
  });
});
