// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
// @ts-expect-error -- jsdom comes without types
import { JSDOM } from 'jsdom';
import { build, createLogger, createServer, type Rolldown } from 'vite';

import { i18nBuildPlugin } from '../plugin';

const root = path.resolve(__dirname, '../..');

/** The package as published, and what a consumer's production build makes of it. */
describe('the published build', () => {
  let dir: string;
  let lib: Rolldown.OutputChunk[];

  const chunksOf = (result: unknown): Rolldown.OutputChunk[] =>
    [result as Rolldown.RolldownOutput].flat()
      .flatMap((output) => output.output)
      .filter((file) => file.type === 'chunk');

  beforeAll(async () => {
    // As when publishing. Under Vitest it's 'test', which gives development JSX.
    vi.stubEnv('NODE_ENV', 'production');
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-lib-')));
    lib = chunksOf(await build({
      root,
      configFile: path.join(root, 'vite.lib.config.ts'),
      logLevel: 'silent',
      build: { outDir: path.join(dir, 'node_modules/vite-bundled-i18n/dist') },
    }));
    // Where a consumer has it. Vite treats code in `node_modules` differently.
    fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'node_modules/vite-bundled-i18n/package.json'));
  }, 60_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('has types for everything that can be imported', () => {
    const installed = path.join(dir, 'node_modules/vite-bundled-i18n');
    const { status, stdout } = spawnSync(process.execPath, [
      path.join(root, 'node_modules/typescript/bin/tsc'),
      '-p', path.join(root, 'tsconfig.types.json'),
      '--outDir', path.join(installed, 'dist'),
    ], { encoding: 'utf8' });
    expect({ status, stdout }).toEqual({ status: 0, stdout: '' });

    const { exports } = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8')) as {
      exports: Record<string, { types: string }>;
    };
    const untyped = Object.keys(exports).filter((entry) => !fs.existsSync(path.join(installed, exports[entry].types)));
    expect(untyped).toEqual([]);
  }, 60_000);

  // Both are optional peer dependencies, and few apps have both.
  it.each([
    ['React', ['react', 'react-dom'], `
      import { createElement } from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { useI18n } from 'vite-bundled-i18n/react';
      import { createTestI18n, I18nTestProvider } from 'vite-bundled-i18n/testing';
      const instance = createTestI18n({ translations: { cart: { title: 'Your cart' } } });
      const Title = () => { const { t, ready } = useI18n('cart'); return createElement('h1', null, ready ? t('cart.title') : 'Loading'); };
      console.log(renderToStaticMarkup(createElement(I18nTestProvider, { instance }, createElement(Title))));
    `],
    ['Vue', ['vue'], `
      import { createSSRApp, h } from 'vue';
      import { renderToString } from 'vue/server-renderer';
      import { useI18n } from 'vite-bundled-i18n/vue';
      import { createTestI18n, createI18nTestPlugin } from 'vite-bundled-i18n/testing';
      const instance = createTestI18n({ translations: { cart: { title: 'Your cart' } } });
      const app = createSSRApp({ setup: () => { const { t, ready } = useI18n('cart'); return () => h('h1', ready.value ? t('cart.title') : 'Loading'); } });
      console.log(await renderToString(app.use(createI18nTestPlugin(instance))));
    `],
  ])('has test helpers that work with only %s installed', async (framework, packages, code) => {
    const app = path.join(dir, `only-${framework}`);
    fs.cpSync(path.join(dir, 'node_modules/vite-bundled-i18n'), path.join(app, 'node_modules/vite-bundled-i18n'), { recursive: true });
    for (const name of packages) {
      fs.symlinkSync(path.join(root, 'node_modules', name), path.join(app, 'node_modules', name));
    }
    fs.writeFileSync(path.join(app, 'test.mjs'), code);
    // Vitest leaves loading the package to Node. In other places Vite bundles it.
    const warnings: string[] = [];
    await build({
      root: app,
      configFile: false,
      customLogger: { ...createLogger('silent'), warn: (message) => { warnings.push(message); } },
      ssr: { noExternal: true },
      build: { ssr: true, rollupOptions: { input: path.join(app, 'test.mjs'), output: { entryFileNames: 'bundled.mjs' } } },
    });
    expect(warnings).toEqual([]);

    for (const file of ['test.mjs', 'dist/bundled.mjs']) {
      const { stdout, stderr } = spawnSync(process.execPath, [file], { cwd: app, encoding: 'utf8' });
      expect({ file, stdout, stderr }).toEqual({ file, stdout: '<h1>Your cart</h1>\n', stderr: '' });
    }
  });

  // Vite replaces `import.meta.hot` with undefined in builds. In this one it
  // has to stay: it is the consumer's dev server that provides it.
  it.each([
    'src/core/createI18n.ts',
    'src/core/runtime-env.ts',
    'src/devtools/mountDevtools.ts',
  ])('can receive dev updates in %s', (source) => {
    const chunk = lib.find((candidate) => path.join(root, source) in candidate.modules);
    const code = chunk?.modules[path.join(root, source)].code ?? '';
    expect(code.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')).toContain('import.meta.hot');
  });

  /** The consumer's side of the build. The app here has no pages of its own. */
  const plugins = () => [i18nBuildPlugin(
    { localesDir: 'locales' },
    { pages: [], locales: ['en'], defaultLocale: 'en', cache: false, emitReports: false },
  )];

  /** Code a consumer's page downloads up front when it only uses `imports`, by entry of the package. */
  async function initialCode(imports: Record<string, string>): Promise<string> {
    const file = path.join(dir, 'app.js');
    fs.writeFileSync(file, `
      ${Object.entries(imports).map(([entry, names]) => `import { ${names} } from '${`vite-bundled-i18n/${entry}`.replace('/index', '')}';`).join('\n')}
      globalThis.used = [${Object.values(imports).join()}];
    `);
    const chunks = chunksOf(await build({
      root: dir,
      configFile: false,
      logLevel: 'silent',
      plugins: plugins(),
      define: { 'process.env.NODE_ENV': '"production"' },
      build: { write: false, modulePreload: { polyfill: false }, rollupOptions: { input: file, external: [/^react/, 'vue'] } },
    }));
    const initial = new Set<Rolldown.OutputChunk>();
    const add = (chunk: Rolldown.OutputChunk | undefined): void => {
      if (!chunk || initial.has(chunk)) return;
      initial.add(chunk);
      for (const name of chunk.imports) add(chunks.find((candidate) => candidate.fileName === name));
    };
    add(chunks.find((chunk) => chunk.isEntry));
    return [...initial].map((chunk) => chunk.code).join('\n');
  }

  it('is built for production', () => {
    expect(lib.map((chunk) => chunk.code).join('\n')).not.toContain('jsx-dev-runtime');
  });

  it.each([
    ['react', 'DevToolbar'],
    ['vanilla', 'initI18n'],
    ['vue', 'createI18nPlugin'],
    ['index', 'createI18n'],
  ])('does not put the devtools drawer in a page that uses %s %s', async (entry, used) => {
    const code = await initialCode({ [entry]: used });
    expect(code).toContain('globalThis.used');
    expect(code).not.toContain('i18n-toolbar-toggle');
  });

  // Bytes after gzip, just above what each takes now. A limit that has to go up
  // is a change to notice, not a number to keep in step.
  it.each<[string, number, Record<string, string>]>([
    ['the core', 4850, { index: 'createI18n' }],
    ['React', 6350, { index: 'createI18n', react: 'I18nProvider, useI18n' }],
    ['React with the toolbar', 6400, { index: 'createI18n', react: 'I18nProvider, useI18n, DevToolbar' }],
    ['Vue', 6100, { vue: 'createI18n, createI18nPlugin, useI18n' }],
    ['vanilla', 5200, { vanilla: 'initI18n' }],
  ])('keeps a page with %s under %i bytes', async (_name, limit, imports) => {
    const code = await initialCode(imports);
    expect(code).not.toContain('vite:preloadError');
    expect(gzipSync(code, { level: 9 }).length).toBeLessThanOrEqual(limit);
  });

  /** Builds an app for production and runs it with `eval` and `new Function` forbidden. */
  async function runCompiledApp(manifestUrl: string, setup = ''): Promise<{ output: string; warnings: string[] }> {
    const file = path.join(dir, 'compiled-app.js');
    fs.writeFileSync(path.join(dir, 'lazy-route.js'), 'export default 1;');
    fs.writeFileSync(file, `
      import { createI18n } from 'vite-bundled-i18n';
      ${setup}
      const i18n = createI18n({
        locale: 'en', defaultLocale: 'en', supportedLocales: ['en'], localesDir: '/locales',
        compiled: { enabled: true, manifestUrl: ${JSON.stringify(manifestUrl)} },
      });
      i18n.loadScope('en', 'cart').then(() => console.log(i18n.translate('en', 'cart.title')));
    `);
    const warnings: string[] = [];
    await build({
      root: dir,
      configFile: false,
      customLogger: { ...createLogger('silent'), warn: (message) => { warnings.push(message); } },
      plugins: plugins(),
      build: { outDir: 'compiled-app', rollupOptions: { input: file, output: { entryFileNames: 'app.mjs' } } },
    });
    const { stdout, stderr } = spawnSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', path.join(dir, 'compiled-app/app.mjs')],
      { encoding: 'utf-8', timeout: 20_000 },
    );
    return { output: (stdout + stderr).trim(), warnings };
  }

  /** What the plugin writes to `compiled/`; the URL ends in a slash. */
  function writeCompiledModules(): string {
    const compiled = path.join(dir, 'page/compiled');
    fs.mkdirSync(compiled, { recursive: true });
    fs.writeFileSync(path.join(compiled, 'cart.mjs'), "export default new Map([['cart.title', 'Your cart']]);");
    fs.writeFileSync(path.join(compiled, 'manifest.mjs'), "export const scopes = { cart: { en: () => import('./cart.mjs') } };");
    return `${pathToFileURL(path.join(dir, 'page')).href}/`;
  }

  // A Content Security Policy without 'unsafe-eval' forbids the same in the browser.
  it('loads compiled translations where eval is forbidden', async () => {
    const { output, warnings } = await runCompiledApp(`${writeCompiledModules()}compiled/manifest.mjs`);
    expect(output).toBe('Your cart');
    expect(warnings).toEqual([]);
  }, 30_000);

  // With `base: './'` the URL is relative. JSON bundles are fetched relative
  // to the page, not to the script in `/assets`, and this has to match.
  it('finds a relative manifest URL from the page', async () => {
    const page = writeCompiledModules();
    const { output } = await runCompiledApp('./compiled/manifest.mjs', `globalThis.document = { baseURI: '${page}' };`);
    expect(output).toBe('Your cart');
  }, 30_000);

  // Vite reports a failed `import()` in an app with `vite:preloadError`, and
  // its docs suggest to reload the page then. Here JSON takes over instead.
  it('does not report a missing manifest as a broken app', async () => {
    const { output } = await runCompiledApp(`${writeCompiledModules()}nowhere.mjs`, `
      globalThis.window = Object.assign(new EventTarget(), { location: {} });
      window.addEventListener('vite:preloadError', () => console.log('RELOAD'));
      globalThis.fetch = async () => Response.json({ cart: { title: 'Your cart, from JSON' } });
      globalThis.lazyRoute = () => import('./lazy-route.js');
    `);
    expect(output).toContain('Falling back to JSON bundles');
    expect(output).toContain('Your cart, from JSON');
    expect(output).not.toContain('RELOAD');
  }, 30_000);

  it('gives no warning in a dev server that serves the package from source', async () => {
    const warnings: string[] = [];
    const server = await createServer({
      root: dir,
      configFile: false,
      customLogger: { ...createLogger('silent'), warn: (message) => { warnings.push(message); } },
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      const chunk = lib.find((candidate) => path.join(root, 'src/core/compiled-runtime.ts') in candidate.modules);
      expect((await server.transformRequest(`/node_modules/vite-bundled-i18n/dist/${chunk!.fileName}`))?.code).toContain('import(');
      expect(warnings).toEqual([]);
    } finally {
      await server.close();
    }
  });

  // The package is marked as free of side effects, so a bundler could drop this.
  it('puts the data from the server on window in an app without React or Vue', async () => {
    const file = path.join(dir, 'server-data-app.js');
    fs.writeFileSync(file, `
      import { initI18n } from 'vite-bundled-i18n/vanilla';
      const { locale, resources } = window.__I18N_RESOURCES__;
      initI18n(
        { locale, defaultLocale: 'en', supportedLocales: ['en'], localesDir: '/locales' },
        { serverResources: resources },
      ).then((i18n) => { document.title = i18n.translate('en', 'cart.title'); });
    `);
    const [{ code }] = chunksOf(await build({
      root: dir,
      configFile: false,
      logLevel: 'silent',
      build: { write: false, rollupOptions: { input: file, output: { format: 'iife', codeSplitting: false } } },
    }));
    const server = await import(pathToFileURL(path.join(dir, 'node_modules/vite-bundled-i18n/dist/server.js')).href) as typeof import('../server');
    vi.stubGlobal('fetch', async () => Response.json({ cart: { title: 'Your cart' } }));
    const { scriptTag } = await server.initServerI18n({
      locale: 'en', defaultLocale: 'en', supportedLocales: ['en'], localesDir: '/locales',
    }, 'cart');
    vi.unstubAllGlobals();

    const page = new JSDOM(`<body>${scriptTag}</body>`, { runScripts: 'outside-only' });
    page.window.eval(code);
    await vi.waitFor(() => expect(page.window.document.title).toBe('Your cart'));
  });

  it('leaves the code for dev updates out of production', async () => {
    expect(await initialCode({ index: 'createI18n' })).not.toContain('could not reload');
  });
});
