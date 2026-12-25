// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Loading TypeScript costs a few hundred milliseconds. Importing the plugin
 * and starting from a warm cache must not pay for it. Runs in a child
 * process because this one has already loaded TypeScript.
 */

const repo = path.resolve(__dirname, '../../..');
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-lazy-ts-'));
  write('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }));
  write('src/pages/Home.tsx', "import { t } from 'vite-bundled-i18n';\nimport '@/ui/Card';\nt('home.title');");
  write('src/ui/Card.tsx', "import { t } from 'vite-bundled-i18n';\nt('home.card');");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function run(body: string): unknown {
  const url = (file: string) => JSON.stringify(pathToFileURL(path.join(repo, 'src', file)).href);
  const script = `
    import { createRequire } from 'node:module';
    const typescriptLoaded = () => Object.keys(createRequire(import.meta.url).cache)
      .some((file) => /[\\\\/]typescript[\\\\/]lib[\\\\/]typescript\\.js$/.test(file));
    const walk = async () => {
      const { walkAll } = await import(${url('extractor/walker.ts')});
      const { createExtractionCache } = await import(${url('extractor/extraction-cache.ts')});
      const cache = createExtractionCache({ dir: ${JSON.stringify(path.join(root, 'cache'))}, pluginVersion: '1', configHash: 'x' });
      const analysis = walkAll({ pages: ['src/pages/*.tsx'], rootDir: ${JSON.stringify(root)}, localesDir: 'locales', defaultLocale: 'en', cache });
      cache.persistToDisk();
      return analysis.allKeys.map((key) => key.key);
    };
    ${body}
  `.replaceAll('__PLUGIN__', url('plugin.ts'));
  const file = path.join(root, 'run.mts');
  fs.writeFileSync(file, script);
  const out = execFileSync(process.execPath, ['--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href, file], {
    cwd: repo, encoding: 'utf-8',
  });
  return JSON.parse(out.trim().split('\n').at(-1)!);
}

describe('loading TypeScript', () => {
  it('is not needed to import the plugin', () => {
    expect(run("await import(__PLUGIN__); console.log(JSON.stringify(typescriptLoaded()));")).toBe(false);
  }, 30_000);

  it('is not needed to walk a project whose files are all cached', () => {
    const walk = 'console.log(JSON.stringify({ keys: await walk(), loaded: typescriptLoaded() }));';
    expect(run(walk)).toEqual({ keys: ['home.title', 'home.card'], loaded: true });
    expect(run(walk)).toEqual({ keys: ['home.title', 'home.card'], loaded: false });
  }, 30_000);

  it('is needed again when the tsconfig changes', () => {
    const walk = 'console.log(JSON.stringify({ keys: await walk(), loaded: typescriptLoaded() }));';
    run(walk);
    write('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '~/*': ['./src/*'] } } }));
    expect(run(walk)).toEqual({ keys: ['home.title'], loaded: true });
  }, 30_000);
});
