// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { createServer, type ViteDevServer } from 'vite';
import * as walkerModule from '../../extractor/walker';
import { emitI18nBuildArtifacts } from '../../plugin/buildPlugin';
import { i18nDevPlugin, type I18nDevPluginOptions } from '../../plugin/devPlugin';
import type { I18nSharedConfig } from '../../core/config';

/**
 * Editing source files while a real Vite dev server runs. The plugin sees
 * the same compiled code and the same order of events as in a project.
 */

// With a named dictionary, a namespace that most pages use stays in the scope
// bundles; a single-page project would otherwise have nothing in them.
const dictionaries = { global: { include: ['shared.*'] } };

let root: string;
let server: ViteDevServer | undefined;

const PAGE = 'src/pages/Cart.tsx';
const page = (body: string, imports = '') => `
  import { useI18n } from 'vite-bundled-i18n/react';
  ${imports}
  const LABELS = { on: 'cart.show.on', off: 'cart.show.off' } as const;
  export default function Cart({ x }: { x: 'on' | 'off' }) {
    const { t } = useI18n('cart.show');
    return <p>{[t('cart.show.title'), t(LABELS[x]), ${body}]}</p>;
  }
`;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-dev-edit-')));
  write('locales/en/cart.json', {
    show: { title: 'Cart', on: 'On', off: 'Off', total: 'Total', note: 'Note' },
    state: { open: 'Open' },
  });
  write('src/components/Note.tsx', "import { t } from 'vite-bundled-i18n'; export const Note = () => t('cart.show.note');");
  write(PAGE, page('null'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

let clock = 0;
function write(file: string, content: unknown): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  // Edits in a test can land within one timestamp tick.
  const time = new Date(Date.now() + ++clock * 1000);
  fs.utimesSync(target, time, time);
}

async function start(options: I18nDevPluginOptions = {}, config: Partial<I18nSharedConfig> = {}, logLevel: 'silent' | 'warn' = 'silent') {
  server = await createServer({
    root,
    configFile: false,
    logLevel,
    appType: 'custom',
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
    optimizeDeps: { noDiscovery: true },
    plugins: [
      {
        name: 'stub-i18n',
        enforce: 'pre',
        resolveId: (id) => (id.startsWith('vite-bundled-i18n') || id.startsWith('react') ? `\0stub:${id}` : undefined),
        load: (id) => (id.startsWith('\0stub:') ? 'export const useI18n = () => {}, t = () => {}, jsx = () => {}, jsxs = jsx, jsxDEV = jsx, Fragment = {};' : undefined),
      },
      i18nDevPlugin({ localesDir: 'locales', dictionaries, ...config }, { pages: ['src/pages/**/*.tsx'], defaultLocale: 'en', cache: true, ...options }),
    ],
  });
  await server.listen();
  const send = vi.spyOn(server.ws, 'send');
  const updates = () => send.mock.calls
    .map(([message]) => message as unknown as { event?: string; data?: { reason: string } })
    .filter((message) => message.event === 'vite-bundled-i18n:resources-updated')
    .map((message) => message.data!.reason);
  return { updates };
}

/** What the browser does after an edit: request the changed module again. */
async function edit(file: string, content: string): Promise<void> {
  write(file, content);
  const url = `/${file}`;
  const module = await server!.moduleGraph.getModuleByUrl(url);
  if (module) server!.moduleGraph.invalidateModule(module);
  await server!.transformRequest(url);
}

async function get(asset: string): Promise<unknown> {
  const { port } = server!.httpServer!.address() as { port: number };
  // Not `fetch`, which may reuse a connection to the server of the last test.
  const [response] = await once(
    http.get({ host: '127.0.0.1', port, path: `/__i18n/${asset}`, agent: false }),
    'response',
  ) as [http.IncomingMessage];
  return json(response);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe.each([{ cache: true }, { cache: false }])('editing source during dev, cache: $cache', ({ cache }) => {
  it('serves a newly used key and tells the browser to reload translations', async () => {
    const { updates } = await start({ cache });
    await server!.transformRequest(`/${PAGE}`);
    expect(await get('en/cart.show.json')).toEqual({ cart: { show: { title: 'Cart', on: 'On', off: 'Off' } } });

    await edit(PAGE, page("t('cart.show.total')"));
    expect(await get('en/cart.show.json')).toEqual({ cart: { show: { title: 'Cart', on: 'On', off: 'Off', total: 'Total' } } });
    await vi.waitFor(() => expect(updates()).toEqual(['routes']));
  });

  it('notices an edit that only adds an import', async () => {
    const { updates } = await start({ cache });
    await server!.transformRequest(`/${PAGE}`);
    await edit(PAGE, page('<Note />', "import { Note } from '../components/Note';"));
    await vi.waitFor(() => expect(updates()).toEqual(['routes']));
    expect(await get('en/cart.show.json')).toMatchObject({ cart: { show: { note: 'Note' } } });
  });

  it('stays quiet when an edit uses the same keys', async () => {
    const { updates } = await start({ cache });
    await server!.transformRequest(`/${PAGE}`);
    await edit(PAGE, page("'plain text'"));
    await settle();
    expect(updates()).toEqual([]);
  });

  it('stays quiet about files that no page uses', async () => {
    const { updates } = await start({ cache });
    write('src/main.tsx', "import { t } from 'vite-bundled-i18n'; t('cart.show.total');");
    await server!.transformRequest('/src/main.tsx');
    await settle();
    expect(updates()).toEqual([]);
  });

  it('writes public assets again when an edit uses another key', async () => {
    fs.mkdirSync(path.join(root, 'public'));
    await start({ cache, emitPublicAssets: true });
    await server!.transformRequest(`/${PAGE}`);
    await edit(PAGE, page("t('cart.show.total')"));
    await vi.waitFor(() => expect(
      JSON.parse(fs.readFileSync(path.join(root, 'public/__i18n/en/_scope/cart.json'), 'utf-8')),
    ).toMatchObject({ cart: { show: { total: 'Total' } } }));
  });

  it('serves a key that a template can use as soon as the locale file has it', async () => {
    write(PAGE, page('t(`cart.state.${x}`)'));
    await start({ cache });
    expect(await get('en/cart.show.json')).toMatchObject({ cart: { state: { open: 'Open' } } });

    write('locales/en/cart.json', { show: { title: 'Cart' }, state: { open: 'Open', closed: 'Closed' } });
    server!.watcher.emit('change', path.join(root, 'locales/en/cart.json'));
    expect(await get('en/cart.show.json')).toMatchObject({ cart: { state: { open: 'Open', closed: 'Closed' } } });
  });
});

describe('saving a locale file with a syntax error', () => {
  const file = 'locales/en/cart.json';
  const save = (content: unknown) => {
    write(file, content);
    server!.watcher.emit('change', path.join(root, file));
  };

  it('keeps serving the last valid version and names the file', async () => {
    await start();
    const warn = vi.spyOn(server!.config.logger, 'warn').mockImplementation(() => {});
    const before = await get('en/cart.show.json');
    expect(before).toMatchObject({ cart: { show: { title: 'Cart' } } });

    save('{ "show": { "title": "Ca');
    expect(await get('en/cart.show.json')).toEqual(before);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path.join('locales', 'en', 'cart.json')));

    save({ show: { title: 'Basket' } });
    expect(await get('en/cart.show.json')).toEqual({ cart: { show: { title: 'Basket' } } });
  });

  it('names a file that was already broken when the server started', async () => {
    write(file, '{ oops');
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((line) => { warnings.push(String(line)); });
    await start({}, {}, 'warn');
    expect(warnings.filter((line) => line.includes('cart.json'))).toHaveLength(1);
  });
});

describe('the extraction cache during dev', () => {
  const build = () => {
    emitI18nBuildArtifacts({
      rootDir: root,
      viteOutDir: path.join(root, 'dist'),
      sharedConfig: { localesDir: 'locales', dictionaries },
      buildConfig: { pages: ['src/pages/**/*.tsx'], locales: ['en'], defaultLocale: 'en', cache: true },
    });
    return JSON.parse(fs.readFileSync(path.join(root, 'dist/__i18n/en/cart.show.json'), 'utf-8')) as unknown;
  };

  it('does not cost the next build any keys', async () => {
    await start();
    await server!.transformRequest(`/${PAGE}`);
    await edit(PAGE, page("t('cart.show.total')"));
    await server!.close();
    server = undefined;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(build()).toEqual({ cart: { show: { title: 'Cart', on: 'On', off: 'Off', total: 'Total' } } });
  });

  it('is saved while the server runs, so Ctrl+C cannot lose it', async () => {
    await start();
    const file = path.join(root, '.i18n/cache/extraction-v3.dev.json');
    const cached = () => Object.keys((JSON.parse(fs.readFileSync(file, 'utf-8')) as { files: object }).files);
    expect(cached()).toEqual([path.join(root, PAGE)]);

    await edit(PAGE, page('<Note />', "import { Note } from '../components/Note';"));
    await vi.waitFor(() => expect(cached()).toContain(path.join(root, 'src/components/Note.tsx')), { timeout: 4000 });
  });

  it('does not make the next build warn about a stale or unfinished build', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start();
    await server!.close();
    server = undefined;
    build();
    expect(warn.mock.calls.flat().filter((line) => String(line).includes('extraction cache'))).toEqual([]);
  });

  it('starts from the cache of an earlier build', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    build();
    const extract = vi.spyOn(await import('../../extractor/extract'), 'extractKeys');
    await start();
    expect(extract).not.toHaveBeenCalled();
  });
});

describe('work per dev server start', () => {
  it('walks the project once for bundles, scope map and diagnostics', async () => {
    const walk = vi.spyOn(walkerModule, 'walkAll');
    await start({}, { bundling: { crossNamespacePacking: true, dev: { leanBundles: true } } });
    await get('en/cart.show.json');
    await get('scope-map.json');
    await get('__dev/analysis.json');
    expect(walk).toHaveBeenCalledTimes(1);
  });

  it('shows custom key fields in the diagnostics', async () => {
    write('src/pages/Cart.tsx', page("({ messageKey: 'cart.show.total' })"));
    await start({}, { extraction: { keyFields: ['messageKey'] } });
    const diagnostics = await get('__dev/analysis.json') as { routes: Array<{ extractedKeys: string[] }> };
    expect(diagnostics.routes[0].extractedKeys).toContain('cart.show.total');
  });

  it('does not list declared dynamic keys as found in the source', async () => {
    await start({}, { bundling: { dynamicKeys: ['cart.show.note'] } });
    expect(await get('en/cart.show.json')).toMatchObject({ cart: { show: { note: 'Note' } } });
    const diagnostics = await get('__dev/analysis.json') as { routes: Array<{ extractedKeys: string[] }> };
    expect(diagnostics.routes[0].extractedKeys).not.toContain('cart.show.note');
  });
});
