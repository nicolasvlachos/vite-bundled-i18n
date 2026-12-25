import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fetchNamespace,
  fetchBundle,
  fetchBundleFromUrl,
  buildLoadPath,
  buildBundlePath,
} from '../../core/fetcher';

describe('buildLoadPath', () => {
  it('builds a path from localesDir, locale, and namespace', () => {
    expect(buildLoadPath('/locales', 'en', 'products')).toBe('/locales/en/products.json');
  });

  it('handles trailing slash in localesDir', () => {
    expect(buildLoadPath('/locales/', 'bg', 'shared')).toBe('/locales/bg/shared.json');
  });
});

describe('buildBundlePath', () => {
  it('builds a bundle path with default base', () => {
    expect(buildBundlePath('/__i18n', 'en', 'products.show')).toBe('/__i18n/en/products.show.json');
  });

  it('builds a dictionary bundle path with default base', () => {
    expect(buildBundlePath('/__i18n', 'en', '_dict/global')).toBe('/__i18n/en/_dict/global.json');
  });

  it('builds a bundle path with custom base', () => {
    expect(buildBundlePath('/build/__i18n', 'en', 'products.show')).toBe('/build/__i18n/en/products.show.json');
  });

  it('normalizes trailing slash on base', () => {
    expect(buildBundlePath('/build/__i18n/', 'en', 'products.show')).toBe('/build/__i18n/en/products.show.json');
  });

  it('works with CDN base path', () => {
    expect(buildBundlePath('https://cdn.example.com/__i18n', 'bg', '_dict/global')).toBe(
      'https://cdn.example.com/__i18n/bg/_dict/global.json',
    );
  });
});

describe('fetchNamespace', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('fetches and parses a JSON namespace file', async () => {
    const mockData = { ok: 'OK', cancel: 'Cancel' };
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockData),
    } as Response);

    const result = await fetchNamespace('/locales', 'en', 'shared');
    expect(result).toEqual(mockData);
    expect(globalThis.fetch).toHaveBeenCalledWith('/locales/en/shared.json');
  });

  it('throws on non-ok response', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    } as Response);

    await expect(fetchNamespace('/locales', 'en', 'missing')).rejects.toThrow();
  });

  it('throws on network error', async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error('Network error'));

    await expect(fetchNamespace('/locales', 'en', 'shared')).rejects.toThrow('Network error');
  });

  it('passes RequestInit to fetch when provided', async () => {
    const mockData = { ok: 'OK' };
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockData),
    } as Response);

    await fetchNamespace('/locales', 'en', 'shared', {
      credentials: 'include',
      headers: { 'X-CSRF-TOKEN': 'abc123' },
    });

    expect(globalThis.fetch).toHaveBeenCalledWith('/locales/en/shared.json', {
      credentials: 'include',
      headers: { 'X-CSRF-TOKEN': 'abc123' },
    });
  });
});

describe('fetchBundle', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('fetches and parses a bundle with default base', async () => {
    const mockBundle = { shared: { ok: 'OK' } };
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockBundle),
    } as Response);

    const result = await fetchBundle('/__i18n', 'en', '_dict/global');
    expect(result).toEqual(mockBundle);
    expect(globalThis.fetch).toHaveBeenCalledWith('/__i18n/en/_dict/global.json');
  });

  it('passes RequestInit to fetch when provided', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    } as Response);

    await fetchBundle('/__i18n', 'en', 'products.show', { cache: 'no-store' });

    expect(globalThis.fetch).toHaveBeenCalledWith('/__i18n/en/products.show.json', {
      cache: 'no-store',
    });
  });

  it('fetches from custom base path', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ shared: { ok: 'OK' } }),
    } as Response);

    await fetchBundle('/build/__i18n', 'en', '_dict/global');

    expect(globalThis.fetch).toHaveBeenCalledWith('/build/__i18n/en/_dict/global.json');
  });

  it('fetches from CDN base path', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ products: { title: 'Products' } }),
    } as Response);

    await fetchBundle('https://cdn.example.com/__i18n', 'bg', 'products.show');

    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://cdn.example.com/__i18n/bg/products.show.json',
    );
  });

  it('throws on non-ok response', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    } as Response);

    await expect(fetchBundle('/__i18n', 'en', 'missing')).rejects.toThrow(
      'Failed to load translation bundle',
    );
  });
});

describe('retrying transient failures', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  const okResponse = { ok: true, status: 200, json: () => Promise.resolve({ shared: { ok: 'OK' } }) } as Response;
  const errorResponse = (status: number) => ({ ok: false, status, statusText: 'Error' }) as Response;

  async function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
    const settled = Promise.allSettled([promise]);
    await vi.runAllTimersAsync();
    return (await settled)[0];
  }

  it('recovers from a dropped connection', async () => {
    vi.mocked(globalThis.fetch)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(okResponse);

    const result = await settle(fetchBundleFromUrl('/__i18n/en/products.json'));

    expect(result).toEqual({ status: 'fulfilled', value: { shared: { ok: 'OK' } } });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('recovers from a temporary gateway error', async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(okResponse);

    const result = await settle(fetchBundleFromUrl('/__i18n/en/products.json'));

    expect(result.status).toBe('fulfilled');
  });

  it('gives up after two retries and rejects with the network error', async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(new TypeError('Failed to fetch'));

    const result = await settle(fetchBundleFromUrl('/__i18n/en/products.json'));

    expect(result.status).toBe('rejected');
    expect((result as PromiseRejectedResult).reason.message).toBe('Failed to fetch');
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry a missing file', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(errorResponse(404));

    const result = await settle(fetchBundleFromUrl('/__i18n/en/products.json'));

    expect(result.status).toBe('rejected');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry a URL that can never be fetched', async () => {
    const invalidUrl = new TypeError('Failed to parse URL', { cause: { code: 'ERR_INVALID_URL' } });
    vi.mocked(globalThis.fetch).mockRejectedValue(invalidUrl);

    await settle(fetchBundleFromUrl('/__i18n/en/products.json'));

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});
