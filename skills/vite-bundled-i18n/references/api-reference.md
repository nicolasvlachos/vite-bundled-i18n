# API Reference

Use this for quick lookup while editing a consumer app.

## Package Entries

| Entry | Purpose |
| --- | --- |
| `vite-bundled-i18n` | Core runtime, `createI18n()`, `defineI18nConfig()`, data helpers, readiness gate, scope-map client |
| `vite-bundled-i18n/plugin` | Vite plugin: `i18nPlugin()`, `i18nDevPlugin()`, `i18nBuildPlugin()`, `emitI18nBuildArtifacts()` |
| `vite-bundled-i18n/react` | `I18nProvider`, `useI18n`, `useGate`, `GateBoundary`, `I18nBoundary`, `DevToolbar`, `mountI18nDevtools` |
| `vite-bundled-i18n/vue` | `createI18nPlugin`, `useI18n`, `useGate` |
| `vite-bundled-i18n/vanilla` | `initI18n`, core runtime exports, compiled runtime helpers |
| `vite-bundled-i18n/server` | SSR helpers |
| `vite-bundled-i18n/testing` | `createTestI18n`, `I18nTestProvider`, `createI18nTestPlugin` |
| `vite-bundled-i18n/eslint` | ESLint plugin and `recommended` / `strict` presets |
| `vite-bundled-i18n/generated` | Consumer-generated `PAGE_SCOPE_MAP`, `I18nPageIdentifier`, and key types |

## Shared Config

```ts
defineI18nConfig({
  localesDir: 'locales',
  dictionaries: {
    global: { keys: ['shared', 'actions'] },
    legal: { include: ['legal.*'] },
  },
  extraction: {
    hookSources: ['@/i18n/useScopedI18n'],
    keyFields: ['labelKey', 'descriptionKey'],
  },
  bundling: {
    crossNamespacePacking: false,
    dynamicKeys: ['status.active', 'status.pending'],
    strictExtraction: { mode: 'warn', missingKeys: 'error' },
    dev: { leanBundles: true },
  },
});
```

Important fields:

- `localesDir`: local folder for plugin analysis, URL path for runtime fetches.
- `dictionaries`: always-loaded named bundles. `keys: ['shared']` means `shared.*`; `include` accepts exact keys or prefix patterns ending in `*`.
- `extraction.hookSources`: module specifiers that re-export or wrap `useI18n`.
- `extraction.keyFields`: extra object property names to scan for translation keys.
- `bundling.crossNamespacePacking`: inline cross-namespace route keys into page bundles when dictionaries are not the desired model.
- `bundling.dynamicKeys`: fully qualified keys that static analysis cannot see.
- `compiled.enabled`: `false` skips compiled modules in the build and fetches JSON at runtime.
- `bundling.strictExtraction`: build-time audit for scope registration, missing keys, unused keys, and orphan dynamic keys.

## Vite Plugin

```ts
i18nPlugin(sharedConfig, {
  pages: ['src/pages/**/*.{ts,tsx}'],
  locales: ['en', 'bg'],
  defaultLocale: 'en',
  generatedOutDir: '.i18n',
  typesOutPath: '.i18n/i18n-generated.ts',
  assetsDir: '__i18n',
  emitTypes: true,
  emitReports: true,
  emitCompiled: true,
  prettyBundles: true, // false: smaller JSON
  dev: {
    emitPublicAssets: false,
    devBar: true,
  },
});
```

Dev serves translation bundles through Vite middleware. Build emits static `__i18n/...` assets, generated types, reports, and compiled modules.

## Runtime Config

```ts
createI18n({
  ...sharedConfig,
  localesDir: '/locales',
  locale: 'en',
  defaultLocale: 'en',
  supportedLocales: ['en', 'bg'],
  cache: {
    runtime: {
      strategy: 'memory',
      eviction: 'lru',
      maxNamespaces: 50,
      pinDictionaries: true,
    },
  },
  compiled: { enabled: 'auto' },
  requestInit: { credentials: 'same-origin' },
  publicBase: '/admin/__i18n', // only if bundles aren't where the build put them
});
```

With `eviction: 'lru'`, translations that mounted components use are never dropped, even over the limits.

Use `resolveUrl(locale, type, name)` only when the app needs complete control over fetch URLs, such as CDN, reverse proxy, or multi-tenant paths.

## React

- `I18nProvider` loads dictionaries on mount and provides the instance.
- `useI18n()` reads what is already loaded: dictionaries and the scopes of the page around it.
- `useI18n('scope.name')` loads and reads a route/page bundle.
- `ready` is true when dictionaries and the requested scope are loaded.
- `I18nBoundary` and `GateBoundary` are available for loading/error boundaries.
- `DevToolbar` and `mountI18nDevtools()` expose bundle diagnostics in dev.

## Vue

- `createI18nPlugin(instance)` installs the app-level provider.
- `useI18n()` reads what is already loaded: dictionaries and the scopes of the page around it.
- `useI18n('scope.name')` loads and reads a route/page bundle.
- `useGate()` exposes readiness gate state.

## Testing

```tsx
import { createTestI18n, I18nTestProvider } from 'vite-bundled-i18n/testing';

const i18n = createTestI18n({
  locale: 'en',
  translations: {
    shared: { ok: 'OK' },
  },
});
```

Use `passthroughMissing: false` when tests should fail on missing seeded keys.

## CLI

```bash
npx vite-bundled-i18n analyze --config i18n.config.json
npx vite-bundled-i18n generate --config i18n.config.json
npx vite-bundled-i18n compile --config i18n.config.json
npx vite-bundled-i18n report --config i18n.config.json
npx vite-bundled-i18n build --config i18n.config.json
npx vite-bundled-i18n clean
npx vite-bundled-i18n rebuild --config i18n.config.json
npx vite-bundled-i18n install-skill
```

`install-skill` copies this skill into a consumer project. Default destination is `.agents/skills/vite-bundled-i18n`. Use `--global`, `--target <skills-dir>`, and `--force` as needed.
