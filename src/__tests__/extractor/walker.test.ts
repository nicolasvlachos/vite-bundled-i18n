import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  resolveImport,
  deriveRouteId,
  discoverNamespaces,
  walkAll,
  walkRoute,
} from '../../extractor/walker';
import { createExtractionCache } from '../../extractor/extraction-cache';
import * as extractModule from '../../extractor/extract';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-walker-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeFile(relativePath: string, content: string) {
  const fullPath = path.join(tmpDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  return fullPath;
}

describe('resolveImport', () => {
  it('resolves a relative .tsx import', () => {
    writeFile('src/components/Header.tsx', 'export function Header() {}');
    const from = path.join(tmpDir, 'src/App.tsx');
    const result = resolveImport('./components/Header', from);
    expect(result).toBe(path.join(tmpDir, 'src/components/Header.tsx'));
  });

  it('resolves a relative .ts import', () => {
    writeFile('src/utils/helpers.ts', 'export const x = 1;');
    const from = path.join(tmpDir, 'src/App.tsx');
    const result = resolveImport('./utils/helpers', from);
    expect(result).toBe(path.join(tmpDir, 'src/utils/helpers.ts'));
  });

  it('resolves index files', () => {
    writeFile('src/components/index.tsx', 'export function C() {}');
    const from = path.join(tmpDir, 'src/App.tsx');
    const result = resolveImport('./components', from);
    expect(result).toBe(path.join(tmpDir, 'src/components/index.tsx'));
  });

  it('returns undefined for package imports', () => {
    const from = path.join(tmpDir, 'src/App.tsx');
    expect(resolveImport('react', from)).toBeUndefined();
    expect(resolveImport('vite-bundled-i18n', from)).toBeUndefined();
  });

  it('resolves tsconfig path aliases', () => {
    writeFile('tsconfig.app.json', JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*'],
        },
      },
    }));
    writeFile('src/components/Header.tsx', 'export function Header() {}');
    const from = path.join(tmpDir, 'src/App.tsx');
    const result = resolveImport('@/components/Header', from, tmpDir);
    expect(result).toBe(path.join(tmpDir, 'src/components/Header.tsx'));
  });

  it('resolves tsconfig path aliases without baseUrl', () => {
    writeFile('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }));
    writeFile('src/components/Header.tsx', '');
    expect(resolveImport('@/components/Header', path.join(tmpDir, 'src/App.tsx'), tmpDir))
      .toBe(path.join(tmpDir, 'src/components/Header.tsx'));
  });

  it('resolves aliases inherited from an extended tsconfig in another folder', () => {
    writeFile('config/tsconfig.base.json', JSON.stringify({ compilerOptions: { paths: { '~/*': ['../src/*'] } } }));
    writeFile('tsconfig.json', JSON.stringify({ extends: './config/tsconfig.base.json' }));
    writeFile('src/ui/Card.tsx', '');
    expect(resolveImport('~/ui/Card', path.join(tmpDir, 'src/App.tsx'), tmpDir))
      .toBe(path.join(tmpDir, 'src/ui/Card.tsx'));
  });

  it('falls through to tsconfig.json when tsconfig.app.json has no paths', () => {
    writeFile('tsconfig.app.json', JSON.stringify({ compilerOptions: { strict: true } }));
    writeFile('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }));
    writeFile('src/ui/Card.tsx', '');
    expect(resolveImport('@/ui/Card', path.join(tmpDir, 'src/App.tsx'), tmpDir))
      .toBe(path.join(tmpDir, 'src/ui/Card.tsx'));
  });

  it('resolves explicit extensions', () => {
    const from = path.join(tmpDir, 'src/App.tsx');
    for (const file of ['Header.tsx', 'util.ts', 'Old.jsx', 'legacy.js', 'esm.mjs', 'mod.mts']) {
      writeFile(`src/${file}`, '');
      expect(resolveImport(`./${file}`, from)).toBe(path.join(tmpDir, 'src', file));
    }
  });

  it('maps JavaScript extensions to their TypeScript source', () => {
    const from = path.join(tmpDir, 'src/App.tsx');
    writeFile('src/util.ts', '');
    writeFile('src/Header.tsx', '');
    writeFile('src/Card.tsx', '');
    expect(resolveImport('./util.js', from)).toBe(path.join(tmpDir, 'src/util.ts'));
    expect(resolveImport('./Header.js', from)).toBe(path.join(tmpDir, 'src/Header.tsx'));
    expect(resolveImport('./Card.jsx', from)).toBe(path.join(tmpDir, 'src/Card.tsx'));
  });

  it('resolves names that contain a dot', () => {
    writeFile('src/user.service.ts', '');
    expect(resolveImport('./user.service', path.join(tmpDir, 'src/App.tsx')))
      .toBe(path.join(tmpDir, 'src/user.service.ts'));
  });

  it('resolves JavaScript index files', () => {
    writeFile('src/components/index.js', '');
    expect(resolveImport('./components', path.join(tmpDir, 'src/App.tsx')))
      .toBe(path.join(tmpDir, 'src/components/index.js'));
  });

  it('ignores stylesheets, JSON and directories', () => {
    writeFile('src/app.css', '');
    writeFile('src/data.json', '{}');
    writeFile('src/folder.js/readme.txt', '');
    const from = path.join(tmpDir, 'src/App.tsx');
    expect(resolveImport('./app.css', from)).toBeUndefined();
    expect(resolveImport('./data.json', from)).toBeUndefined();
    expect(resolveImport('./folder.js', from)).toBeUndefined();
  });

  it('returns undefined for unresolvable imports', () => {
    const from = path.join(tmpDir, 'src/App.tsx');
    expect(resolveImport('./nonexistent', from)).toBeUndefined();
  });
});

describe('deriveRouteId', () => {
  it('derives route id from entry point', () => {
    expect(
      deriveRouteId('/project/src/pages/products/index.tsx', '/project'),
    ).toBe('products/index');
  });

  it('handles nested routes', () => {
    expect(
      deriveRouteId('/project/src/pages/admin/users/list.tsx', '/project'),
    ).toBe('admin/users/list');
  });

  it('handles root page', () => {
    expect(deriveRouteId('/project/src/pages/index.tsx', '/project')).toBe(
      'index',
    );
  });

  it('handles non-pages paths gracefully', () => {
    expect(deriveRouteId('/project/src/views/Home.tsx', '/project')).toBe(
      'src/views/Home',
    );
  });
});

describe('discoverNamespaces', () => {
  it('discovers namespace files from locale directory', () => {
    writeFile('locales/en/shared.json', '{}');
    writeFile('locales/en/products.json', '{}');
    writeFile('locales/en/global.json', '{}');
    const result = discoverNamespaces(path.join(tmpDir, 'locales'), 'en');
    expect(result.sort()).toEqual(['global', 'products', 'shared']);
  });

  it('returns empty array for missing directory', () => {
    expect(
      discoverNamespaces(path.join(tmpDir, 'nonexistent'), 'en'),
    ).toEqual([]);
  });
});

describe('walkRoute', () => {
  it('walks a single file and extracts keys', () => {
    const entry = writeFile(
      'src/pages/Home.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Home() {
        const { t } = useI18n();
        return <h1>{t('shared.ok', 'OK')}</h1>;
      }
    `,
    );

    const result = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
    });
    expect(result.keys).toHaveLength(1);
    expect(result.keys[0].key).toBe('shared.ok');
    expect(result.files).toContain(entry);
  });

  it('follows imports and extracts keys from the full tree', () => {
    writeFile(
      'src/components/Header.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Header() {
        const { t } = useI18n();
        return <header>{t('global.appName', 'Store')}</header>;
      }
    `,
    );

    const entry = writeFile(
      'src/pages/Home.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      import { Header } from '../components/Header';
      export function Home() {
        const { t } = useI18n('home');
        return <div><Header /><h1>{t('home.title', 'Welcome')}</h1></div>;
      }
    `,
    );

    const result = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
    });
    expect(result.keys).toHaveLength(2);
    expect(result.keys.map((k) => k.key).sort()).toEqual([
      'global.appName',
      'home.title',
    ]);
    expect(result.scopes).toContain('home');
    expect(result.files).toHaveLength(2);
  });

  it('handles circular imports without infinite loop', () => {
    writeFile(
      'src/a.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      import { B } from './b';
      export function A() {
        const { t } = useI18n();
        return <B>{t('shared.a', 'A')}</B>;
      }
    `,
    );
    writeFile(
      'src/b.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      import { A } from './a';
      export function B({ children }: any) {
        const { t } = useI18n();
        return <div>{t('shared.b', 'B')}{children}</div>;
      }
    `,
    );

    const entry = path.join(tmpDir, 'src/a.tsx');
    const result = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
    });
    expect(result.keys).toHaveLength(2);
    expect(result.keys.map((k) => k.key).sort()).toEqual([
      'shared.a',
      'shared.b',
    ]);
  });

  it('deduplicates keys from multiple files using the same key', () => {
    writeFile(
      'src/components/Footer.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Footer() {
        const { t } = useI18n();
        return <footer>{t('shared.ok', 'OK')}</footer>;
      }
    `,
    );

    const entry = writeFile(
      'src/pages/Home.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      import { Footer } from '../components/Footer';
      export function Home() {
        const { t } = useI18n();
        return <div>{t('shared.ok', 'OK')}<Footer /></div>;
      }
    `,
    );

    const result = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
    });
    // shared.ok appears in both files but should be deduplicated
    expect(result.keys.filter((k) => k.key === 'shared.ok')).toHaveLength(1);
  });

  it('follows tsconfig path alias imports in the route tree', () => {
    writeFile('tsconfig.app.json', JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*'],
        },
      },
    }));

    writeFile(
      'src/components/Header.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Header() {
        const { t } = useI18n();
        return <header>{t('global.appName', 'Store')}</header>;
      }
    `,
    );

    const entry = writeFile(
      'src/pages/Home.tsx',
      `
      import { Header } from '@/components/Header';
      export function Home() {
        return <Header />;
      }
    `,
    );

    const result = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
    });

    expect(result.keys.map((k) => k.key)).toContain('global.appName');
    expect(result.files).toContain(path.join(tmpDir, 'src/components/Header.tsx'));
  });
});

describe('walkRoute — scope registration patterns', () => {
  it('aggregates scopes declared by child components (pattern B)', () => {
    // Entry file composes children; children declare scopes.
    writeFile(
      'src/components/Sidebar.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Sidebar() {
        const { t } = useI18n('sidebar.admin');
        return <nav>{t('sidebar.admin.heading', 'Admin')}</nav>;
      }
    `,
    );
    writeFile(
      'src/components/MainContent.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function MainContent() {
        // No scope argument — just reads from the already-loaded cache.
        const { t } = useI18n();
        return <main>{t('sidebar.admin.welcome', 'Welcome')}</main>;
      }
    `,
    );
    const entry = writeFile(
      'src/pages/Admin.tsx',
      `
      import { Sidebar } from '../components/Sidebar';
      import { MainContent } from '../components/MainContent';
      export function Admin() {
        // Entry itself composes — never calls useI18n with a scope literal.
        return <><Sidebar /><MainContent /></>;
      }
    `,
    );

    const result = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
    });

    // route.scopes aggregates across the graph — the child's scope counts.
    expect(result.scopes).toContain('sidebar.admin');
    // route.entryScopes stays empty — the entry file never declared a scope.
    expect(result.entryScopes).toEqual([]);
    // Both patterns coexist: a child using useI18n() (no args) still
    // contributes extracted keys to the route.
    expect(result.keys.map((k) => k.key).sort()).toEqual([
      'sidebar.admin.heading',
      'sidebar.admin.welcome',
    ]);
  });

  it('captures entryScopes only when the entry file itself declares a scope (pattern A)', () => {
    writeFile(
      'src/components/Details.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Details() {
        const { t } = useI18n();
        return <div>{t('products.show.price', '$0')}</div>;
      }
    `,
    );
    const entry = writeFile(
      'src/pages/ProductsShow.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      import { Details } from '../components/Details';
      export function ProductsShow() {
        const { t } = useI18n('products.show');
        return <section>{t('products.show.title', 'Product')}<Details /></section>;
      }
    `,
    );

    const result = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
    });

    expect(result.scopes).toContain('products.show');
    expect(result.entryScopes).toEqual(['products.show']);
  });
});

describe('walkRoute with ExtractionCache', () => {
  function makeCache() {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-walker-cache-'));
    return {
      cache: createExtractionCache({
        dir: cacheDir,
        pluginVersion: '0.4.1',
        configHash: 'test',
      }),
      cacheDir,
    };
  }

  it('populates the cache on a cold walk', () => {
    const entry = writeFile(
      'src/pages/Home.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Home() {
        const { t } = useI18n('home');
        return <h1>{t('home.title', 'Welcome')}</h1>;
      }
    `,
    );
    const { cache, cacheDir } = makeCache();

    walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
      cache,
    });

    expect(cache.size()).toBe(1);
    const entryCache = cache.get(entry);
    expect(entryCache?.keys.map((k) => k.key)).toContain('home.title');
    expect(entryCache?.scopes).toContain('home');
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('skips the AST parse on a warm walk with unchanged mtime/size', () => {
    const entry = writeFile(
      'src/pages/Home.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Home() {
        const { t } = useI18n('home');
        return <h1>{t('home.title', 'Welcome')}</h1>;
      }
    `,
    );
    const { cache, cacheDir } = makeCache();

    // Cold walk populates the cache.
    walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
      cache,
    });

    // Warm walk — spy on extractKeys and verify it's not called for the entry.
    const extractSpy = vi.spyOn(extractModule, 'extractKeys');
    const warm = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
      cache,
    });

    expect(extractSpy).not.toHaveBeenCalled();
    expect(warm.keys.map((k) => k.key)).toContain('home.title');
    expect(warm.scopes).toContain('home');

    extractSpy.mockRestore();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('re-parses a file when its mtime changes', () => {
    const entry = writeFile(
      'src/pages/Home.tsx',
      "export function Home() { return null; }",
    );
    const { cache, cacheDir } = makeCache();

    walkRoute(entry, { rootDir: tmpDir, extractionScope: 'global', cache });

    // Touch the file so mtime advances.
    const later = Date.now() + 5_000;
    fs.utimesSync(entry, later / 1000, later / 1000);
    fs.writeFileSync(
      entry,
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Home() {
        const { t } = useI18n('home');
        return <h1>{t('home.title', 'Welcome')}</h1>;
      }
    `,
    );

    const extractSpy = vi.spyOn(extractModule, 'extractKeys');
    const warm = walkRoute(entry, {
      rootDir: tmpDir,
      extractionScope: 'global',
      cache,
    });

    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(warm.keys.map((k) => k.key)).toContain('home.title');
    extractSpy.mockRestore();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('follows cached import paths without re-resolving', () => {
    writeFile(
      'src/components/Header.tsx',
      `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Header() {
        const { t } = useI18n();
        return <header>{t('global.appName', 'Store')}</header>;
      }
    `,
    );
    const entry = writeFile(
      'src/pages/Home.tsx',
      `
      import { Header } from '../components/Header';
      export function Home() { return <Header />; }
    `,
    );
    const { cache, cacheDir } = makeCache();

    walkRoute(entry, { rootDir: tmpDir, extractionScope: 'global', cache });

    const extractSpy = vi.spyOn(extractModule, 'extractKeys');
    const warm = walkRoute(entry, { rootDir: tmpDir, extractionScope: 'global', cache });

    expect(extractSpy).not.toHaveBeenCalled();
    expect(warm.keys.map((k) => k.key)).toContain('global.appName');
    expect(warm.files).toHaveLength(2);
    extractSpy.mockRestore();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
});

describe('walkAll — lazy imports', () => {
  const keysOf = (routeId: string, pages = ['src/pages/**/*.tsx']) => {
    const analysis = walkAll({ pages, rootDir: tmpDir, localesDir: 'locales', defaultLocale: 'en' });
    return analysis.routes.find((route) => route.routeId === routeId)!.keys.map((key) => key.key).sort();
  };
  const page = (name: string, extra = '') => writeFile(`src/pages/${name}.tsx`, `
    import { useI18n } from 'vite-bundled-i18n/react';
    ${extra}
    export default function Page() { const { t } = useI18n('${name.toLowerCase()}.show'); return t('${name.toLowerCase()}.show.title'); }
  `);
  const component = (file: string, key: string) => writeFile(file, `
    import { useI18n } from 'vite-bundled-i18n/react';
    export default function C() { const { t } = useI18n(); return t('${key}'); }
  `);

  it('follows lazy components', () => {
    page('Cart', "const Modal = lazy(() => import('../components/Modal'));");
    component('src/components/Modal.tsx', 'cart.show.modal');
    expect(keysOf('Cart')).toEqual(['cart.show.modal', 'cart.show.title']);
  });

  it('does not pull every page into a page that imports the router', () => {
    page('Cart', "import { paths } from '../router';");
    page('Admin');
    writeFile('src/router.tsx', `
      export const paths = {};
      export const routes = [lazy(() => import('./pages/Cart')), lazy(() => import('./pages/Admin'))];
    `);
    expect(keysOf('Cart')).toEqual(['cart.show.title']);
  });

  it('follows a lazy component that the pages glob also matches when it has no scope', () => {
    page('Cart', "const Modal = lazy(() => import('./cart/Modal'));");
    component('src/pages/cart/Modal.tsx', 'cart.show.modal');
    expect(keysOf('Cart')).toEqual(['cart.show.modal', 'cart.show.title']);
  });

  it('leaves a lazy sub-page with its own scope to its own bundle', () => {
    page('Cart', "const Admin = lazy(() => import('./Admin'));");
    page('Admin');
    expect(keysOf('Cart')).toEqual(['cart.show.title']);
  });
});

describe('walkAll — imports of cached files', () => {
  it('finds an import target that was created after the importer was cached', () => {
    writeFile('src/pages/Cart.tsx', `
      import { useI18n } from 'vite-bundled-i18n/react';
      import { Total } from '../components/Total';
      export default function Cart() { const { t } = useI18n('cart.show'); return t('cart.show.title'); }
    `);
    const cache = createExtractionCache({ dir: path.join(tmpDir, 'cache'), pluginVersion: '1', configHash: 'x' });
    const walk = () => walkAll({
      pages: ['src/pages/*.tsx'], rootDir: tmpDir, localesDir: 'locales', defaultLocale: 'en', cache,
    }).allKeys.map((key) => key.key);

    expect(walk()).toEqual(['cart.show.title']);
    writeFile('src/components/Total.tsx', `
      import { useI18n } from 'vite-bundled-i18n/react';
      export function Total() { const { t } = useI18n(); return t('cart.show.total'); }
    `);
    expect(walk()).toEqual(['cart.show.title', 'cart.show.total']);
  });

  it('picks up aliases added after the importer was cached', () => {
    writeFile('src/pages/Cart.tsx', "import '@/components/Total';");
    writeFile('src/components/Total.tsx', "import { t } from 'vite-bundled-i18n';\nt('cart.show.total');");
    const cache = createExtractionCache({ dir: path.join(tmpDir, 'cache'), pluginVersion: '1', configHash: 'x' });
    const walk = () => walkAll({
      pages: ['src/pages/*.tsx'], rootDir: tmpDir, localesDir: 'locales', defaultLocale: 'en', cache,
    }).allKeys.map((key) => key.key);

    expect(walk()).toEqual([]);
    writeFile('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }));
    expect(walk()).toEqual(['cart.show.total']);
  });
});

describe('walkRoute — optional keys', () => {
  it('treats a key as required when any call requires it', () => {
    const entry = writeFile('src/pages/Cart.tsx', `
      import { useI18n } from 'vite-bundled-i18n/react';
      export default function Cart() {
        const { t, tryGet } = useI18n('cart.show');
        return [tryGet('cart.note'), tryGet('cart.title'), t('cart.title')];
      }
    `);
    const { keys } = walkRoute(entry, { rootDir: tmpDir, extractionScope: 'global' });
    expect(keys.map(({ key, optional }) => ({ key, optional: optional === true }))).toEqual([
      { key: 'cart.note', optional: true },
      { key: 'cart.title', optional: false },
    ]);
  });
});
