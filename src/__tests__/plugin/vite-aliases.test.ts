// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { build, createServer, type AliasOptions, type Plugin } from 'vite';
import * as walkerModule from '../../extractor/walker';
import { emitI18nBuildArtifacts, i18nPlugin } from '../../plugin';

/**
 * Aliases that exist only in the Vite config. Each case runs through Vite
 * itself, which has to find the same file for the app as we do for the keys.
 */

const repo = path.resolve(__dirname, '../../..');
let root: string;

function write(file: string, content: unknown): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
}

/** A page whose only key of its own is `cart.page`, importing `specifier`. */
function writePage(specifier: string): void {
  write('src/pages/Cart.ts', `
    import { t } from 'vite-bundled-i18n';
    import { useI18n } from 'vite-bundled-i18n/react';
    import { label } from '${specifier}';
    export default () => { useI18n('cart'); return [t('cart.page'), label()]; };
  `);
}

const component = (key: string) => `import { t } from 'vite-bundled-i18n'; export const label = () => t('${key}');`;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-alias-')));
  write('package.json', { type: 'module' });
  write('locales/en/cart.json', { page: 'Page', label: 'Label', other: 'Other', library: 'Library' });
  write('src/ui/Label.ts', component('cart.label'));
  write('src/other/Label.ts', component('cart.other'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const stub: Plugin = {
  name: 'stub-i18n',
  enforce: 'pre',
  resolveId: (id) => (id.startsWith('vite-bundled-i18n') ? `\0stub:${id}` : undefined),
  load: (id) => (id.startsWith('\0stub:') ? 'export const useI18n = () => {}, t = (key) => key;' : undefined),
};

const i18n = () => i18nPlugin(
  // The dictionary keeps `cart` in the page's own bundle; see "shared namespaces".
  { localesDir: 'locales', dictionaries: { global: { include: ['shared.*'] } } },
  { pages: ['src/pages/**/*.ts'], locales: ['en'], defaultLocale: 'en' },
);

async function keysAfterBuild(alias: AliasOptions, plugins: Plugin[] = []): Promise<string[]> {
  const result = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    resolve: { alias },
    plugins: [stub, ...plugins, i18n()],
    build: { rollupOptions: { input: path.join(root, 'src/pages/Cart.ts'), preserveEntrySignatures: 'strict' } },
  });
  const code = [result].flat().flatMap((output) => ('output' in output ? output.output : []))
    .map((file) => (file.type === 'chunk' ? file.code : '')).join('\n');
  const bundle = JSON.parse(fs.readFileSync(path.join(root, 'dist/__i18n/en/cart.json'), 'utf-8')) as { cart: object };

  // Whatever Vite put in the app, the bundle has to have the keys for.
  const used = [...new Set([...code.matchAll(/cart\.(\w+)/g)].map((match) => match[1]))].sort();
  expect(Object.keys(bundle.cart).sort()).toEqual(expect.arrayContaining(used));
  return Object.keys(bundle.cart).sort();
}

describe('aliases from the Vite config', () => {
  it.each<[string, string, () => AliasOptions]>([
    ['an absolute path', '@/ui/Label', () => ({ '@': path.join(root, 'src') })],
    ['a path from the project root', '@/ui/Label', () => ({ '@': '/src' })],
    ['a trailing slash', '@/ui/Label', () => ({ '@/': '/src/' })],
    ['a file', '#label', () => ({ '#label': '/src/ui/Label.ts' })],
    ['a regular expression', '~Label', () => [{ find: /^~(.*)$/, replacement: '/src/ui/$1' }]],
    ['a path relative to the importing file', '@ui/Label', () => ({ '@ui': '../ui' })],
    ['the first of several matches', '@/Label', () => [
      { find: '@', replacement: '/src/ui' },
      { find: '@', replacement: '/src/other' },
    ]],
    ['no alias, but a path from the project root', '/src/ui/Label', () => []],
  ])('follows an import through %s', async (_name, specifier, alias) => {
    writePage(specifier);
    expect(await keysAfterBuild(alias())).toEqual(['label', 'page']);
  });

  it('only matches whole path segments', async () => {
    write('src/@uikit/Label.ts', component('cart.other'));
    writePage('/src/@uikit/Label');
    expect(await keysAfterBuild({ '/src/@ui': '/src/ui' })).toEqual(['other', 'page']);
  });

  it('follows an alias that a plugin adds', async () => {
    writePage('@/ui/Label');
    const framework: Plugin = { name: 'framework', config: () => ({ resolve: { alias: { '@': '/src' } } }) };
    expect(await keysAfterBuild([], [framework])).toEqual(['label', 'page']);
  });

  it('prefers the Vite alias over a different one in tsconfig', async () => {
    write('tsconfig.json', { compilerOptions: { paths: { '@/*': ['./src/other/*'] } } });
    writePage('@/Label');
    expect(await keysAfterBuild({ '@': '/src/ui' })).toEqual(['label', 'page']);
  });

  it('does not walk into a package that an alias points to', async () => {
    write('node_modules/ui-kit/index.js', component('cart.library'));
    writePage('ui');
    const result = keysAfterBuild({ ui: path.join(root, 'node_modules/ui-kit/index.js') });
    // The app does contain that code, so skip the comparison with it.
    await result.catch(() => {});
    const bundle = JSON.parse(fs.readFileSync(path.join(root, 'dist/__i18n/en/cart.json'), 'utf-8')) as { cart: object };
    expect(Object.keys(bundle.cart)).toEqual(['page']);
  });

  it('does not walk into a package that is imported by its path', async () => {
    write('node_modules/ui-kit/index.js', "export const label = () => t('cart.library'), t = (key) => key;");
    writePage('/node_modules/ui-kit/index.js');
    const walk = vi.spyOn(walkerModule, 'walkAll');
    await keysAfterBuild([]).catch(() => {});
    expect(walk.mock.results[0].value.routes[0].files).toEqual([path.join(root, 'src/pages/Cart.ts')]);
  });

  it('does not try tsconfig for an import that Vite takes from a package', async () => {
    write('node_modules/ui-kit/index.js', "export const label = () => 'package';");
    write('tsconfig.json', { compilerOptions: { paths: { ui: ['./src/other/Label.ts'] } } });
    writePage('ui');
    expect(await keysAfterBuild({ ui: path.join(root, 'node_modules/ui-kit/index.js') })).toEqual(['page']);
  });

  it('leaves the file this plugin generates out of the routes that import it', async () => {
    writePage('../ui/Label');
    fs.appendFileSync(path.join(root, 'src/pages/Cart.ts'), "\nexport * from 'vite-bundled-i18n/generated';");
    const walk = vi.spyOn(walkerModule, 'walkAll');
    await keysAfterBuild([]);
    const [route] = walk.mock.results[0].value.routes;
    expect(route.files.map((file: string) => path.relative(root, file)).sort()).toEqual(['src/pages/Cart.ts', 'src/ui/Label.ts']);
  });

  it('follows them in the dev server', async () => {
    writePage('@/ui/Label');
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      server: { port: 0, strictPort: false, host: '127.0.0.1' },
      optimizeDeps: { noDiscovery: true },
      resolve: { alias: { '@': '/src' } },
      plugins: [stub, i18n()],
    });
    try {
      await server.listen();
      const { port } = server.httpServer!.address() as { port: number };
      const [response] = await once(
        http.get({ host: '127.0.0.1', port, path: '/__i18n/en/cart.json', agent: false }),
        'response',
      ) as [http.IncomingMessage];
      expect(await json(response)).toEqual({ cart: { page: 'Page', label: 'Label' } });
    } finally {
      await server.close();
    }
  });
});

type Result = { keys: string[]; output: string };

const shared = { localesDir: 'locales', dictionaries: { global: { include: ['shared.*'] } } };
const pages = { pages: ['src/pages/**/*.ts'], locales: ['en'], defaultLocale: 'en' };

const keysIn = (file: string): string[] =>
  Object.keys((JSON.parse(fs.readFileSync(file, 'utf-8')) as { cart: object }).cart).sort();

/** `vite-bundled-i18n generate`, run in the folder with the Vite config. */
function generate(rootDir = '.'): Result {
  write('i18n.config.json', { ...shared, ...pages, rootDir });
  const { status, stdout, stderr } = spawnSync(process.execPath, [
    '--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href,
    path.join(repo, 'src/cli/index.ts'),
    'generate',
  ], { cwd: root, encoding: 'utf-8', timeout: 10_000 });
  expect(status, stderr).toBe(0);
  const [file] = fs.globSync('**/.i18n/**/en/cart.json', { cwd: root });
  return { keys: keysIn(path.join(root, file)), output: stdout + stderr };
}

/** A build script that calls the function, run in the folder with the Vite config. */
function emit(rootDir = '.'): Result {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { assetsOutDir } = emitI18nBuildArtifacts({
    rootDir: path.join(root, rootDir),
    viteOutDir: path.join(root, 'dist'),
    sharedConfig: shared,
    buildConfig: pages,
  });
  return { keys: keysIn(path.join(assetsOutDir, 'en/cart.json')), output: warn.mock.calls.flat().join('\n') };
}

describe.each([
  ['the CLI', generate],
  ['emitI18nBuildArtifacts', emit],
])('aliases from the Vite config in %s', (_name, run) => {
  it('follows aliases from the config file and from plugins', () => {
    write('vite.config.js', `export default {
      resolve: { alias: { '#ui': '/src/ui' } },
      plugins: [{ name: 'framework', config: () => ({ resolve: { alias: { '@': '/src' } } }) }],
    };`);
    write('src/ui/Label.ts', `import '@/other/Label';\n${component('cart.label')}`);
    writePage('#ui/Label');
    expect(run().keys).toEqual(['label', 'other', 'page']);
  }, 30_000);

  it('follows an alias with a regular expression', () => {
    write('vite.config.js', "export default { resolve: { alias: [{ find: /^~UI\\/(.*)$/i, replacement: '/src/ui/$1' }] } };");
    writePage('~ui/Label');
    expect(run().keys).toEqual(['label', 'page']);
  }, 30_000);

  it('uses the aliases for a production build', () => {
    write('vite.config.js', `export default ({ command, mode }) => ({
      resolve: { alias: { '#ui': command === 'build' && mode === 'production' ? '/src/ui' : '/src/other' } },
    });`);
    writePage('#ui/Label');
    expect(run().keys).toEqual(['label', 'page']);
  }, 30_000);

  it('picks up an alias added since the last run', () => {
    writePage('#ui/Label');
    expect(run().keys).toEqual(['page']);
    write('vite.config.js', "export default { resolve: { alias: { '#ui': '/src/ui' } } };");
    expect(run().keys).toEqual(['label', 'page']);
  }, 30_000);

  // `root: 'client'` in the config: the pages aren't next to it.
  it('finds the config of a project whose root is a subfolder', () => {
    fs.mkdirSync(path.join(root, 'client'));
    for (const folder of ['src', 'locales']) fs.renameSync(path.join(root, folder), path.join(root, 'client', folder));
    write('vite.config.js', "export default { root: 'client', resolve: { alias: { '#ui': '/src/ui' } } };");
    writePage('#ui/Label');
    fs.renameSync(path.join(root, 'src/pages'), path.join(root, 'client/src/pages'));
    expect(run('client').keys).toEqual(['label', 'page']);
  }, 30_000);

  it('ignores the config of a project around this one', () => {
    fs.mkdirSync(path.join(root, 'example'));
    for (const folder of ['src', 'locales']) fs.renameSync(path.join(root, folder), path.join(root, 'example', folder));
    write('vite.config.js', "export default { resolve: { alias: { '#ui': '/src/ui' } } };");
    writePage('#ui/Label');
    fs.renameSync(path.join(root, 'src/pages'), path.join(root, 'example/src/pages'));
    expect(run('example')).toEqual({ keys: ['page'], output: expect.not.stringContaining('Vite config') as string });
  }, 30_000);

  // With pnpm this package can't import `vite` itself: it isn't a dependency.
  it.each([
    ['index.js', 'export const resolveConfig = resolve;'],
    // Vite 5 and 6 give `require.resolve` a wrapper like this one.
    ['index.cjs', "['resolveConfig'].forEach((name) => { module.exports[name] = resolve; });"],
  ])('loads the config with the Vite that the project has installed (%s)', (entry, exported) => {
    write('vite.config.js', 'export default {};');
    write('node_modules/vite/package.json', { name: 'vite', type: 'module', exports: `./${entry}` });
    write(`node_modules/vite/${entry}`, `const resolve = async ({ root = process.cwd() }) => ({
      root,
      resolve: { alias: [{ find: '#ui', replacement: root + '/src/ui' }] },
    });
    ${exported}`);
    writePage('#ui/Label');
    expect(run().keys).toEqual(['label', 'page']);
  }, 30_000);

  it('finishes even if a Vite plugin keeps something running', () => {
    write('vite.config.js', `export default {
      plugins: [{ name: 'watcher', configResolved() { setInterval(() => {}, 1000); } }],
    };`);
    writePage('../ui/Label');
    expect(run().keys).toEqual(['label', 'page']);
  }, 30_000);

  it.each([
    ['throws', "throw new Error('needs a database');", 'needs a database'],
    ['stops the process', 'process.exit(3);', 'exit code 3'],
  ])('names the problem and carries on when the Vite config %s', (_problem, config, message) => {
    write('vite.config.js', config);
    writePage('../ui/Label');
    const { keys, output } = run();
    expect(keys).toEqual(['label', 'page']);
    expect(output).toContain('vite.config.js');
    expect(output).toContain(message);
  }, 30_000);

  it('works in a project without a Vite config', () => {
    writePage('../ui/Label');
    const { keys, output } = run();
    expect(keys).toEqual(['label', 'page']);
    expect(output).not.toContain('Vite config');
  }, 30_000);
});

describe('emitI18nBuildArtifacts called by the Vite config itself', () => {
  it('does not load that config again and again', () => {
    write('vite.config.js', `
      import fs from 'node:fs';
      import { emitI18nBuildArtifacts } from ${JSON.stringify(path.join(repo, 'src/plugin/buildPlugin.ts'))};
      fs.appendFileSync('loads.txt', '.');
      if (fs.readFileSync('loads.txt').length > 3) throw new Error('loaded over and over');
      emitI18nBuildArtifacts({
        rootDir: process.cwd(), viteOutDir: 'nested',
        sharedConfig: ${JSON.stringify(shared)}, buildConfig: ${JSON.stringify(pages)},
      });
      export default { resolve: { alias: { '#ui': '/src/ui' } } };
    `);
    writePage('#ui/Label');
    expect(emit()).toEqual({ keys: ['label', 'page'], output: '' });
    expect(fs.readFileSync(path.join(root, 'loads.txt'), 'utf-8')).toBe('.');
  }, 30_000);
});
