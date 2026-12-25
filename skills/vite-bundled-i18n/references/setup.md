# Consumer Setup

Use this when adding or migrating `vite-bundled-i18n` in a Vite app.

## Install

```bash
npm install vite-bundled-i18n
```

Optional peer dependencies depend on the app:

- React apps need `react` and `react-dom`.
- Vue apps need `vue`.
- ESLint integration needs `eslint`.

## Locale Layout

Use one folder per locale and one JSON file per namespace:

```text
locales/
  en/
    shared.json
    products.json
  bg/
    shared.json
    products.json
```

Keep equivalent namespace files across locales. Missing keys can be surfaced by strict extraction and the ESLint rule that checks literal `t()` keys.

## Shared Config

Define shared package config once and import it from both the runtime and Vite plugin:

```ts
// src/i18n/config.ts
import { defineI18nConfig } from 'vite-bundled-i18n';

export const i18nConfig = defineI18nConfig({
  localesDir: 'locales',
  dictionaries: {
    global: { keys: ['shared', 'actions'] },
  },
  bundling: {
    strictExtraction: { mode: 'warn', missingKeys: 'error' },
  },
});
```

`localesDir` is relative to the project root for the Vite plugin. At runtime it is a URL path, so most browser apps pass `/${i18nConfig.localesDir}` to `createI18n()`.

## Vite Plugin

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { i18nPlugin } from 'vite-bundled-i18n/plugin';
import { i18nConfig } from './src/i18n/config';

export default defineConfig({
  plugins: [
    react(),
    i18nPlugin(i18nConfig, {
      pages: ['src/pages/**/*.{ts,tsx}'],
      locales: ['en', 'bg'],
      defaultLocale: 'en',
      typesOutPath: 'src/i18n/generated.ts',
    }),
  ],
});
```

Choose `pages` globs that match route/page entry files, not every component. The extractor follows imports from those pages.

## Runtime Instance

```ts
// src/i18n/index.ts
import { createI18n } from 'vite-bundled-i18n';
import { i18nConfig } from './config';

export const i18n = createI18n({
  ...i18nConfig,
  localesDir: `/${i18nConfig.localesDir}`,
  locale: 'en',
  defaultLocale: 'en',
  supportedLocales: ['en', 'bg'],
});
```

## React Wiring

```tsx
import { I18nProvider } from 'vite-bundled-i18n/react';
import { i18n } from './i18n';

export function App() {
  return (
    <I18nProvider instance={i18n} fallback={null}>
      <Router />
    </I18nProvider>
  );
}
```

In route/page components:

```tsx
import { useI18n } from 'vite-bundled-i18n/react';

export function ProductPage() {
  const { t, ready } = useI18n('products.show');
  if (!ready) return null;
  return <h1>{t('products.show.title', 'Product details')}</h1>;
}
```

Use `useI18n()` without a scope for UI that only needs dictionaries (app shells, nav, buttons, footers), and in children of a page that already loads the scope.

## Vue Wiring

```ts
import { createApp } from 'vue';
import { createI18nPlugin } from 'vite-bundled-i18n/vue';
import { i18n } from './i18n';
import App from './App.vue';

createApp(App).use(createI18nPlugin(i18n)).mount('#app');
```

Inside components:

```ts
import { useI18n } from 'vite-bundled-i18n/vue';

const { t, ready } = useI18n('products.show');
```

## Generated Types

The plugin writes generated key and scope types to `typesOutPath`. Import runtime generated values only from:

```ts
import { PAGE_SCOPE_MAP, type I18nPageIdentifier } from 'vite-bundled-i18n/generated';
```

For TypeScript, map that package entry to the generated file when the app's setup needs an explicit path:

```json
{
  "compilerOptions": {
    "paths": {
      "vite-bundled-i18n/generated": ["./src/i18n/generated.ts"]
    }
  }
}
```

## ESLint Setup

Flat config:

```ts
import i18n from 'vite-bundled-i18n/eslint';

export default [
  i18n.flatConfigs.recommended,
];
```

Use `i18n.flatConfigs.strict` once the locale layout is stable. Legacy ESLint config can use `plugin:vite-bundled-i18n/recommended` or `plugin:vite-bundled-i18n/strict`.
