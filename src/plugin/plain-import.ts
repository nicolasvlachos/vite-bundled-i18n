import type { Plugin } from 'vite';

/** The call in `core/compiled-runtime.ts`, as it is in the source and in the published file. */
const MANIFEST_IMPORT = /\bimport\((?=\s*\/\* @vite-ignore \*\/\s*resolveManifestUrl\()/;

const PLACEHOLDER = '__vite_i18n_import__(';

/**
 * Hooks that keep the runtime's `import()` of the compiled manifest a plain
 * one in production builds.
 *
 * Vite wraps every `import()` in its preload helper, which has two problems
 * here. It reports a failed import with `vite:preloadError`, on which many
 * apps reload the page, as Vite's docs suggest, while a missing manifest only
 * means that JSON is used. And an app without lazy routes gets the helper, a
 * tenth of this package's size, for this call alone.
 *
 * So Vite sees a placeholder instead, until its own step is done.
 */
export const plainManifestImport: Pick<Plugin, 'transform' | 'renderChunk'> = {
  transform: {
    // Read by Vite 6.3 and later. Before that, the check in the handler does it.
    filter: { code: MANIFEST_IMPORT },
    handler(code) {
      if (!MANIFEST_IMPORT.test(code)) return null;
      return { code: code.replace(MANIFEST_IMPORT, PLACEHOLDER), map: null };
    },
  },
  renderChunk(code) {
    if (!code.includes(PLACEHOLDER)) return null;
    return { code: code.replaceAll(PLACEHOLDER, 'import('), map: null };
  },
};
