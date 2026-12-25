import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';

const entries = {
  index: path.resolve(__dirname, 'src/index.ts'),
  react: path.resolve(__dirname, 'src/react.ts'),
  vanilla: path.resolve(__dirname, 'src/vanilla.ts'),
  vue: path.resolve(__dirname, 'src/vue.ts'),
  server: path.resolve(__dirname, 'src/server-entry.ts'),
  plugin: path.resolve(__dirname, 'src/plugin.ts'),
  'cli/index': path.resolve(__dirname, 'src/cli/index.ts'),
  testing: path.resolve(__dirname, 'src/testing.ts'),
  eslint: path.resolve(__dirname, 'src/eslint.ts'),
  // Shim for the `vite-bundled-i18n/generated` runtime export. Empty
  // placeholder; the plugin overrides this via a resolve.alias at build time.
  'core/i18n-generated-shim': path.resolve(__dirname, 'src/core/i18n-generated-shim.ts'),
  // Not exported to consumers. As an entry it gets a file of its own, which
  // keeps the devtools drawer out of their production bundles.
  'devtools/index': path.resolve(__dirname, 'src/devtools/index.ts'),
};

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'),
) as { version: string };

export default defineConfig({
  publicDir: false,
  define: {
    __VITE_BUNDLED_I18N_VERSION__: JSON.stringify(pkg.version),
    // Vite builds replace this with `undefined`. It is the consumer's dev
    // server that provides it, so it has to survive ours.
    'import.meta.hot': 'import.meta.hot',
  },
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      'vite-bundled-i18n/generated': path.resolve(__dirname, 'src/core/i18n-generated.ts'),
    },
  },
  build: {
    emptyOutDir: true,
    lib: {
      entry: entries,
      formats: ['es'],
    },
    minify: false,
    sourcemap: true,
    target: 'es2023',
    outDir: 'dist',
    rollupOptions: {
      external: [
        'react',
        'react-dom',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'vue',
        'vite',
        'typescript',
        'tinyglobby',
        'eslint',
        /^node:/,
      ],
      output: {
        entryFileNames: (chunkInfo) => `${chunkInfo.name}.js`,
      },
    },
  },
});
