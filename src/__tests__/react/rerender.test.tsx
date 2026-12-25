import { memo, useMemo } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../../core/createI18n';
import { t as globalT } from '../../core/t';
import type { I18nInstance, TFunction } from '../../core/types';
import { I18nProvider } from '../../react/I18nProvider';
import { useI18n } from '../../react/useI18n';

let instance: I18nInstance;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  instance = createI18n({
    locale: 'en',
    defaultLocale: 'en',
    supportedLocales: ['en', 'bg'],
    localesDir: '/locales',
    dictionaries: { global: { keys: ['shared'] } },
  });
  instance.addResources('en', 'shared', { ok: 'OK' });
  instance.markDictionaryLoaded('en', 'global');
  globalThis.fetch = vi.fn().mockImplementation(() => Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ products: { title: 'Products' } }),
  } as Response));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('useI18n re-rendering', () => {
  it('leaves components alone when an unrelated page scope loads', async () => {
    let renders = 0;
    const NavItem = memo(function NavItem() {
      renders += 1;
      return <a href="/">{useI18n().t('shared.ok')}</a>;
    });
    render(<I18nProvider instance={instance}><NavItem /></I18nProvider>);
    const before = renders;

    await act(() => instance.loadScope('en', 'products'));

    expect(instance.translate('en', 'products.title')).toBe('Products');
    expect(renders).toBe(before);
  });

  it('updates a component when a scope loaded elsewhere delivers its missing key', async () => {
    const Title = memo(() => <h1>{useI18n().t.dynamic('products.title')}</h1>);
    render(<I18nProvider instance={instance}><Title /></I18nProvider>);
    expect(screen.getByRole('heading').textContent).toBe('products.title');

    await act(() => instance.loadScope('en', 'products'));

    expect(screen.getByRole('heading').textContent).toBe('Products');
  });

  it('updates a component when a translation it shows changes', () => {
    const Title = memo(() => <h1>{useI18n().t('shared.ok')}</h1>);
    render(<I18nProvider instance={instance}><Title /></I18nProvider>);

    act(() => instance.addResources('en', 'shared', { ok: 'Okay' }));

    expect(screen.getByRole('heading').textContent).toBe('Okay');
  });

  it('updates memoized children that received t from their parent', async () => {
    const Child = memo(({ t }: { t: TFunction }) => <h1>{t.dynamic('products.title')}</h1>);
    const Parent = memo(() => {
      const { t } = useI18n();
      return <div>{t('shared.ok')}<Child t={t} /></div>;
    });
    render(<I18nProvider instance={instance}><Parent /></I18nProvider>);

    await act(() => instance.loadScope('en', 'products'));

    expect(screen.getByRole('heading').textContent).toBe('Products');
  });

  it('updates values memoized on t', async () => {
    const Title = memo(() => {
      const { t } = useI18n();
      const title = useMemo(() => t.dynamic('products.title'), [t]);
      return <h1>{title}</h1>;
    });
    render(<I18nProvider instance={instance}><Title /></I18nProvider>);

    await act(() => instance.loadScope('en', 'products'));

    expect(screen.getByRole('heading').textContent).toBe('Products');
  });

  it('updates children that use the global t() under a component using the hook', async () => {
    const Child = () => <h1>{globalT.dynamic('products.title')}</h1>;
    const Parent = memo(() => <div>{useI18n().t('shared.ok')}<Child /></div>);
    // The provider registers the global instance in an effect.
    const { setGlobalInstance } = await import('../../core/t');
    setGlobalInstance(instance);
    render(<I18nProvider instance={instance}><Parent /></I18nProvider>);

    await act(() => instance.loadScope('en', 'products'));

    expect(screen.getByRole('heading').textContent).toBe('Products');
  });

  it('updates every component when the locale changes', async () => {
    instance.addResources('bg', 'shared', { ok: 'Добре' });
    instance.markDictionaryLoaded('bg', 'global');
    const Title = memo(() => {
      const { t, locale } = useI18n();
      return <h1>{locale}: {t('shared.ok')}</h1>;
    });
    render(<I18nProvider instance={instance}><Title /></I18nProvider>);

    await act(() => instance.changeLocale('bg'));

    expect(screen.getByRole('heading').textContent).toBe('bg: Добре');
  });

  it('reloads a scope that was unloaded while its component is mounted', async () => {
    const Page = memo(() => {
      const { t, ready } = useI18n('products' as never);
      return <h1>{ready ? t.dynamic('products.title') : 'loading'}</h1>;
    });
    render(<I18nProvider instance={instance}><Page /></I18nProvider>);
    await act(async () => {});
    expect(screen.getByRole('heading').textContent).toBe('Products');

    await act(async () => instance.unloadNamespace('en', 'products'));
    await act(async () => {});

    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading').textContent).toBe('Products');
  });
});
