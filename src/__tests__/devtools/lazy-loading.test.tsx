import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type DevGlobal = typeof globalThis & { __VITE_I18N_DEV__?: boolean };

const config = {
  locale: 'en',
  defaultLocale: 'en',
  supportedLocales: ['en'],
  localesDir: '/locales',
};

/** Counts evaluations of the devtools module, which is what costs users bytes. */
const devtoolsLoaded = vi.fn();

describe('devtools loading', () => {
  beforeEach(() => {
    vi.resetModules();
    devtoolsLoaded.mockClear();
    vi.doMock('../../devtools/mountDevtools', async (importOriginal) => {
      devtoolsLoaded();
      return importOriginal();
    });
  });

  afterEach(() => {
    vi.doUnmock('../../devtools/mountDevtools');
    delete (globalThis as DevGlobal).__VITE_I18N_DEV__;
    document.body.innerHTML = '';
  });

  async function renderToolbar() {
    const { createI18n } = await import('../../core/createI18n');
    const { I18nProvider } = await import('../../react/I18nProvider');
    const { DevToolbar } = await import('../../react/DevToolbar');
    return render(<I18nProvider instance={createI18n(config)}><DevToolbar /></I18nProvider>);
  }

  it('never loads the drawer for DevToolbar in production', async () => {
    (globalThis as DevGlobal).__VITE_I18N_DEV__ = false;

    await renderToolbar();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(devtoolsLoaded).not.toHaveBeenCalled();
  });

  it('loads the drawer for DevToolbar in development', async () => {
    (globalThis as DevGlobal).__VITE_I18N_DEV__ = true;

    await renderToolbar();

    expect(await screen.findByTestId('i18n-toolbar-toggle')).toBeDefined();
    expect(devtoolsLoaded).toHaveBeenCalledTimes(1);
  });

  it('does not mount the drawer when DevToolbar unmounts while it is loading', async () => {
    (globalThis as DevGlobal).__VITE_I18N_DEV__ = true;

    const { unmount } = await renderToolbar();
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.queryByTestId('i18n-toolbar-toggle')).toBeNull();
  });
});
