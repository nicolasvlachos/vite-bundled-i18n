# vite-bundled-i18n

Make translations behave like code: split, scoped, and bundled per route.

```bash
npm i vite-bundled-i18n
```

Traditional i18n treats translations as global runtime data — loaded all at once, resolved by key lookup, impossible to tree-shake. `vite-bundled-i18n` treats them as **code dependencies**. The Vite plugin walks your page components at build time, extracts the exact keys each route uses via AST analysis, and emits scope-matched bundles. Each page ships only the translations it needs.

The result: a 50-page admin panel with 3,000 translation keys loads ~40 keys on any given page instead of all 3,000. The rest are tree-shaken at build time and never sent to the client.

## How It Works

```
Source files           Build pipeline            Production output
─────────────         ─────────────────         ──────────────────
ProductsPage.tsx  ──→  AST extraction     ──→   __i18n/en/products.index.json  (12 keys)
CartPage.tsx      ──→  Key tracking       ──→   __i18n/en/cart.json            (8 keys)
Layout.tsx        ──→  Dictionary rules   ──→   __i18n/en/_dict/global.json    (shared keys)
                       Scope bundling
                       Type generation    ──→   .i18n/i18n-generated.ts        (full autocomplete)
```

The Vite plugin parses your import graph, maps every `t()` / `useI18n()` / `i18nKey()` call to the route that reached it, and emits per-route JSON plus optional compiled `Map` modules. The runtime is a thin `t()` that loads the right bundle on demand. React, Vue, and vanilla adapters share one framework-agnostic core, 4.7–6.4 kB after gzip in production.

## Features

### What makes it different

- **Scope bundles** — each route loads only its own translations in one HTTP request
- **Page scope map** — framework-neutral `scope-map.json` + typed `PAGE_SCOPE_MAP` const, so any router can parallelize scope loads with component resolution ([router integration](#router-integration))
- **Readiness gate** — framework-agnostic `i18n.gate` tracks outstanding `loadScope()` calls; React `<GateBoundary>` / `useGate()` and Vue `useGate()` consume it directly. One primitive, zero consumer counters
- **`createScopeMapClient()`** — typed runtime client for the emitted scope-map, with in-flight dedup and generation-safe invalidation. Works in any router context
- **Cross-namespace packing** (opt-in) — inline a route's cross-namespace keys, tree-shaken, into its scope bundle. 1–3 foreign keys don't force a whole dictionary to load globally
- **Persistent extraction cache** — per-file AST results survive between runs, so later dev starts and builds only parse files that changed ([numbers](#performance))
- **Lean dev bundles** — dev responses contain only keys that pages use, as in production, so a key that would be missing in production is missing in dev too. Opt out via `bundling.dev.leanBundles: false`
- **Live updates in dev** — edited texts and newly used keys appear in the open page without a reload
- **`t.dynamic()` + `bundling.dynamicKeys`** — loose-typed escape hatch for runtime-computed keys, paired with a config list so declared dynamic keys actually ship
- **`vite-bundled-i18n/testing`** — `createTestI18n`, `I18nTestProvider`, `createI18nTestPlugin` — synchronous, network-free, ready-by-default for unit tests
- **Progressive autocomplete** — generated types let the IDE suggest one key segment at a time

### Also included

- **Dictionary ownership** — named dictionaries claim keys by `include` / `exclude` / `priority` and stay in memory
- **Placeholder validation** — `t('cart.total', { amount })` is type-checked against `{{amount}}` in the JSON
- **Compiled mode** — `Map`-based modules for O(1) lookups without JSON parsing, with JSON as the fallback. Also works under a strict Content Security Policy
- **Multi-framework** — React, Vue, vanilla JS share a single core
- **SSR** — server rendering with automatic client hydration, also under a strict Content Security Policy
- **AST extraction** — `t()`, `tryGet()`, `has()`, `require()`, `useI18n()`, `i18nKey()`, `defineI18nData()`, conditional keys, templates such as `` t(`orders.status.${s}`) ``, configurable `keyFields`, `as const` objects, string enums, helper functions that receive `t` as a parameter
- **[Strict extraction](#strict-extraction)** — catches missing keys, unused keys and pages without a scope at build time
- **[ESLint plugin](#eslint-plugin)** — flags code the extractor can't see while you type
- **Dev toolbar** — scope-aware missing-key panel (filters by current route, resets on locale change and HMR), per-namespace bundle efficiency, live updates on navigation

## Performance

What a page has to load, for an app with 3,000 translation keys:

| | Traditional i18n | vite-bundled-i18n |
|---|---|---|
| Keys per page load | 3,000 (all) | 25–40 (route-extracted) |
| Scope bundle size | N/A (monolithic) | ~97% smaller than the source namespace |
| HTTP requests per route | many (or one huge) | 1 scope bundle + cached dictionaries |
| Compiled-mode `t('key')` | JSON parse + path traversal | O(1) `Map.get` |

What the plugin adds to dev starts and builds, for a generated app with 50 pages, 150 components, 3,000 keys and 2 locales:

| | Vite alone | First run | Later runs |
|---|---|---|---|
| Dev server start | 0.07 s | 0.28 s | 0.18 s |
| `vite build` | 0.18 s | 0.77 s | 0.34 s |

Fastest of 14 runs on an Apple M3 Pro. In dev, an edited text is in the bundle a few milliseconds after saving, and a newly used key after about 30 ms. Finding the keys of 200 pages and 600 components takes 1.4 s the first time and 0.2 s after that.

Production runtime after gzip, without your translations:

| `createI18n` | with React | with Vue | `initI18n` (vanilla) |
|---|---|---|---|
| 4.7 kB | 6.3 kB | 6.1 kB | 5.1 kB |

The extraction cache persists to `.i18n/cache/` and auto-invalidates on plugin upgrade, config change, or Node major version change. Disable with `cache: false` or `VITE_I18N_NO_CACHE=1`. See [API docs — Extraction cache](./docs/api.md#extraction-cache-cache).

Compiled mode replaces JSON parsing with pre-resolved flat `Map` modules. Faster than JSON at the browser level (no parse on first lookup) and cacheable by the browser's module loader. Downloads are about the same size as the JSON bundles after gzip. Falls back to JSON automatically when compiled modules aren't available.

Lean dev bundles contain only the keys that pages use. On a 50-page admin, dev scope responses dropped from ~140 kB to ~8 kB. Opt out via `bundling.dev.leanBundles: false` to get full namespaces.

If you don't use compiled mode, set `compiled: { enabled: false }` in the shared config. Builds then skip those modules, which makes them faster on large apps.

## Setup

Three files wire everything together:

### 1. Config — declare dictionaries and locale directory

```ts
// src/i18n.config.ts
import { defineI18nConfig } from 'vite-bundled-i18n'

export const i18nConfig = defineI18nConfig({
  localesDir: 'locales',
  dictionaries: {
    global: {
      include: ['shared.*', 'global.*', 'actions.*'],
      exclude: ['shared.validation.*'],
      priority: 1,
      pinned: true,
    },
  },
})
```

### 2. Runtime instance — holds locale state

```ts
// src/i18n.ts
import { createI18n } from 'vite-bundled-i18n'
import { i18nConfig } from './i18n.config'

export const i18n = createI18n({
  ...i18nConfig,
  localesDir: '/locales',
  locale: 'en',
  defaultLocale: 'en',
  supportedLocales: ['en', 'bg'],
})
```

### 3. Vite plugin — extraction, types, and bundle emission

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { i18nPlugin } from 'vite-bundled-i18n/plugin'
import { i18nConfig } from './src/i18n.config'

export default defineConfig({
  plugins: [
    react(),
    i18nPlugin(i18nConfig, {
      pages: ['src/pages/**/*.tsx'],
      locales: ['en', 'bg'],
      defaultLocale: 'en',
    }),
  ],
})
```

### 4. TypeScript — enable autocomplete

```json
{
  "compilerOptions": {
    "paths": {
      "vite-bundled-i18n/generated": ["./.i18n/i18n-generated.ts"]
    }
  },
  "include": ["src", ".i18n"]
}
```

Types are generated automatically during `npm run dev` and `npm run build`.

## React

```tsx
import { I18nProvider } from 'vite-bundled-i18n/react'
import { i18n } from './i18n'

// Provider loads dictionaries, blocks until ready.
createRoot(root).render(
  <I18nProvider instance={i18n} fallback={<Spinner />}>
    <App />
  </I18nProvider>,
)
```

```tsx
import { useI18n } from 'vite-bundled-i18n/react'

function ProductsPage() {
  const { t, ready } = useI18n('products.index')
  if (!ready) return <Skeleton />

  return <h1>{t('products.index.heading', 'All Products')}</h1>
}
```

**`useI18n(scope)`** triggers a single HTTP request to load the scope bundle. Dictionaries are always available. Previously visited scopes are instant (cached). Missing-key warnings are automatically suppressed while a scope is loading — no need to guard every `useMemo`.

**`useI18n()` without a scope** returns a translator bound to the current cache — whatever's already loaded (dictionaries + any scope the parent or sibling components registered). Use this in child components below a page that has already declared its scope, or in layout components that only read dictionary keys.

```tsx
// Pattern A — page registers its own scope
function ProductsPage() {
  const { t } = useI18n('products.show')  // loads products.show bundle
  return <section><Header /><Details /></section>
}

// Pattern B — page composes children; each child declares its own scope
function AdminPage() {
  return <><Sidebar /><MainContent /></>  // no scope at the page level
}
function Sidebar() {
  const { t } = useI18n('sidebar.admin')  // child registers
  return <nav>{t('sidebar.admin.heading')}</nav>
}
function MainContent() {
  const { t } = useI18n()                 // reads whatever's loaded
  return <main>{t('sidebar.admin.welcome')}</main>
}
```

Both patterns feed the same `PAGE_SCOPE_MAP` — the walker aggregates scopes across the full route tree, so routers using the [integration pattern](#router-integration) preload correctly either way.

**`I18nBoundary`** handles scope loading without early returns:

```tsx
<I18nBoundary scope="products.index" fallback={<Skeleton />}>
  <ProductsPage />
</I18nBoundary>
```

**Navigation lifecycle:** The provider persists across page navigations (Inertia, React Router, Next.js). Dictionaries load once. Each page scope loads on mount — only the page content waits, not the layout.

## Router Integration

`useI18n('products.show')` triggers the scope load on mount — but mount only happens *after* the router has resolved the matched component. On slow connections this serializes the scope fetch behind the component chunk. `PAGE_SCOPE_MAP` unblocks this: the scope list for every page is a build-time constant, fully typed, importable anywhere.

Combine it with your router's async page-resolve hook and `Promise.all` so both promises race in parallel:

```ts
import {
  PAGE_SCOPE_MAP,
  type I18nPageIdentifier,
} from 'vite-bundled-i18n/generated'
import { i18n } from './i18n'

// Sketch — adapt to your router's resolve API
async function resolvePage(
  pageId: I18nPageIdentifier,
  loadComponent: () => Promise<unknown>,
) {
  const scopes = PAGE_SCOPE_MAP[pageId]
  const locale = i18n.getLocale()
  await Promise.all([
    loadComponent(),
    ...scopes.map((scope) => i18n.loadScope(locale, scope)),
  ])
}
```

Calling `loadScope` is safe from concurrent paths. The runtime deduplicates by `(locale, scope)` — 100 parallel calls fire exactly one fetch and share the same promise. On fetch failure, that promise rejects and the in-flight entry clears, so a retry starts fresh. Side effects (cache writes, devbar state, dependent scope flags) run once per logical load, not once per caller.

**Page identifiers.** The default strips `src/pages/` and common `.tsx` / `.page.tsx` suffixes:

```
src/pages/giftcards/show.tsx       → 'giftcards/show'
src/pages/products/show.page.tsx   → 'products/show'
```

When your router exposes a different token at runtime, override:

```ts
i18nPlugin(config, {
  pages: ['admin/**/pages/*.tsx'],
  locales: ['en'],
  defaultLocale: 'en',
  pageIdentifier: (abs) =>
    abs.replace(/^.*?\/admin\//, 'admin/').replace(/\.tsx$/, ''),
})
```

Whatever your function returns becomes the key in `scope-map.json` (served at `/__i18n/scope-map.json` in dev, emitted at build under `assetsDir`) and the `I18nPageIdentifier` union in generated types. Routers that want the data without types can fetch the JSON directly.

For pure runtime access without tying into the plugin's type generation, `createScopeMapClient()` is the framework-agnostic fetcher:

```ts
import { createScopeMapClient } from 'vite-bundled-i18n'

const scopeMap = createScopeMapClient()
await scopeMap.load()
scopeMap.getSync('products/show') // ['products.show']
```

Dedupes concurrent `load()` calls, invalidation during an in-flight fetch is generation-safe, and the default URL honors the plugin-injected base path so Laravel / subdirectory deploys work without wiring.

## Readiness gate

`i18n.gate` is a framework-agnostic primitive that tracks outstanding `loadScope()` calls. Every scope load auto-registers; when all settle, the gate flips back to ready. React and Vue adapters read it directly — no consumer counter needed.

```tsx
import { GateBoundary, useGate } from 'vite-bundled-i18n/react'

// Children always mounted; fallback overlays while loading.
<GateBoundary fallback={<LoadingBar />}>
  <App />
</GateBoundary>

// Or read the state manually.
function Indicator() {
  const { ready, pendingCount } = useGate()
  if (ready) return null
  return <Spinner label={`Loading ${pendingCount} scope(s)…`} />
}
```

Vue exposes the same shape:

```ts
import { useGate } from 'vite-bundled-i18n/vue'
const { ready, pendingCount } = useGate()
```

`loadScope()` tracks the gate by default, so apps don't need readiness counters of their own. Per-call opt-out:

```ts
await i18n.loadScope(locale, scope, { trackReadiness: false })
```

See [API docs — Readiness gate](./docs/api.md#createreadinessgate--instancegate).

## Vue

```ts
import { createApp } from 'vue'
import { createI18nPlugin } from 'vite-bundled-i18n/vue'
import { i18n } from './i18n'

createApp(App).use(createI18nPlugin(i18n)).mount('#app')
```

```vue
<script setup lang="ts">
import { useI18n } from 'vite-bundled-i18n/vue'
const { t, ready } = useI18n('products.index')
</script>
```

## Vanilla JS

```ts
import { createI18n, getTranslations } from 'vite-bundled-i18n'

const i18n = createI18n({ /* config */ })
const translations = await getTranslations(i18n, 'products.index')
translations.get('products.index.heading')
```

## Translator API

The translator object (from `useI18n`, `getTranslations`, or `initServerI18n`):

```ts
t('products.index.heading')                         // resolve key
t('products.index.heading', 'Fallback')             // with fallback string
t('cart.total', { amount: 9.99 })                   // with interpolation
t('cart.total', { amount: 9.99 }, '{{amount}} EUR') // interpolation + fallback

translations.has('actions.save')                    // check existence
translations.tryGet('shared.ok')                    // undefined on miss (no fallback)
translations.require('shared.ok')                   // throws on miss
translations.namespace('global').get('nav.home')    // namespace-scoped access
translations.forLocale('bg').get('shared.ok')       // cross-locale lookup

t.dynamic(`status.${state}`)                        // escape hatch — loose-typed
t.dynamic(`status.${state}`, 'Unknown')             // same overloads as t()
```

`t.dynamic(key)` accepts any string, bypassing the typed `TranslationKey` union. Identical runtime to `t()` — only the type contract differs. Use for keys assembled from variables. Pair with `bundling.dynamicKeys` so declared runtime keys actually ship:

```ts
defineI18nConfig({
  localesDir: 'locales',
  bundling: {
    // Each key is injected into every route whose scope primary namespace
    // matches. Dictionary-owned keys are skipped; orphans (no matching
    // route, no dictionary) emit a build warning.
    dynamicKeys: ['status.active', 'status.pending', 'status.failed'],
  },
})
```

## Dictionaries

Dictionaries define which translations are preloaded globally (layout, nav, shared UI):

```ts
dictionaries: {
  global: {
    include: ['shared.*', 'global.*', 'actions.*'],
    exclude: ['shared.validation.*'],
    priority: 1,
    pinned: true,
  },
}
```

- `include` — key ownership patterns: `shared.*`, `checkout.summary.*`, `shared.ok`
- `exclude` — carve out sub-namespaces after include
- `priority` — higher priority claims matching keys first
- `pinned` — a label for reports and the devtools. All dictionaries stay in memory unless `cache.runtime.pinDictionaries` is `false`
- Dictionary bundles include **all** matching keys (the "always available" layer). Scope bundles are the per-page optimization.

## Key Tree-Shaking

Traditional i18n ships every translation key to every page. `vite-bundled-i18n` automatically removes unused keys from scope bundles at build time — the same way a JS bundler tree-shakes unused exports.

### How it works

1. **AST extraction** — the Vite plugin parses your page components and their entire import graph. Every `t('key')`, `useI18n('scope')`, `i18nKey('key')`, and configured `keyField` property is recorded.

2. **Key mapping** — extracted keys are mapped to their source namespace. `t('products.index.heading')` → namespace `products`, key path `index.heading`.

3. **Scope bundle generation** — for each route, the plugin reads the full namespace JSON file (e.g. `locales/en/products.json` with 882 keys), then **prunes it to only the keys that route's AST extraction found** (e.g. 25 keys). The remaining 857 keys are dropped from that bundle entirely.

4. **Dictionary bundles are not tree-shaken** — they include all keys matching the `include`/`exclude` patterns. Dictionaries are the "always available" layer for shared UI (nav, actions, validation). Tree-shaking only applies to scope bundles.

5. **Cross-namespace packing** (opt-in via `bundling.crossNamespacePacking: true`) — when a route references a handful of keys from a foreign namespace (e.g. `giftcards.show` uses `vendors.compact.name` once), those keys are tree-shaken and inlined into the scope bundle. One HTTP request covers everything the route needs. Keys already owned by a dictionary are skipped so the global layer isn't duplicated. Dev middleware mirrors the behavior by serving cross-namespace extras alongside each scope request, so dev and production resolve keys identically. See [API docs](./docs/api.md#bundlingcrossnamespacepacking) for the emitted shape.

### What you get

```
locales/en/products.json          →  882 keys (source file)
__i18n/en/products.index.json     →   25 keys (scope bundle for products.index page)
__i18n/en/products.show.json      →   18 keys (scope bundle for products.show page)
__i18n/en/_dict/global.json       →   86 keys (dictionary bundle — not tree-shaken)
```

The devtools drawer shows the efficiency per namespace on every page:

```
products: 25 / 882 keys used on this page — 857 keys treeshaken (97% smaller bundle)
shared:   12 / 86 keys used  — loaded via dictionary (always available)
```

### Build reports

The build generates reports that show exactly what was extracted, what's missing, and what's unused:

- `missing.json` — keys referenced in your code that don't exist in locale files
- `unused.json` — keys in locale files that no route references (candidates for removal)
- `stats.json` — per-route and per-namespace extraction statistics
- `ownership.json` — which dictionary owns which key, with collision data
- `scope-map.json` — framework-neutral `page id → { scopes, dictionaries }` index ([router integration](#router-integration))

### Edge cases

Keys that the AST extractor **cannot see** (a variable from an API, a template that doesn't start with a namespace) won't appear in scope bundles. See the [Getting Started guide](./docs/getting-started.md#9-dynamic-keys-unsafe-patterns) for strategies to handle dynamic keys safely — typically by placing them in a dictionary instead.

## Production Output

```
__i18n/{locale}/_dict/{name}.json      — dictionary bundles (JSON)
__i18n/{locale}/{scope}.json           — scope bundles (JSON)
__i18n/scope-map.json                  — page id → scopes index
__i18n/compiled/manifest.js            — compiled module manifest
__i18n/compiled/{locale}/...           — compiled Map modules (optional)
```

- **Caching:** bundle URLs have no content hash. Serve `__i18n/` with revalidation (`Cache-Control: no-cache` with ETags) or a short `max-age`, so that browsers pick up the bundles of a new deploy.
- **Size:** `prettyBundles: false` in the plugin options writes the JSON without indentation, about 10% smaller after gzip.
- **Network errors:** failed requests are tried twice more when that can help (connection errors, 408, 429, 502–504).
- **Content Security Policy:** neither mode needs `'unsafe-eval'`. `script-src` has to allow the origin of `__i18n/` for compiled modules, and `connect-src` for JSON.

## Server-Side Rendering

```ts
import { initServerI18n } from 'vite-bundled-i18n/server'

const { translations, scriptTag } = await initServerI18n(config, 'products.show')
const html = renderToString(<App translations={translations} />)
// Inject scriptTag into HTML — the client hydrates from it
```

React and Vue adapters detect and consume the hydrated data automatically.

## Dev Mode

Translation bundles are served via Vite middleware — no files written to disk. Types regenerate on locale file changes. When you save a locale file or use a new key, the open page updates without a reload.

**Dev toolbar.** Mount it once. It shows nothing in production, and its code isn't part of production bundles:

```tsx
import { DevToolbar } from 'vite-bundled-i18n/react'

<I18nProvider instance={i18n}>
  <App />
  <DevToolbar />
</I18nProvider>
```

Vue and vanilla apps use `mountI18nDevtools()`. See [API docs — Devtools](./docs/api.md#devtools).

Missing-key entries are tagged with the current scope and a monotonic epoch. Navigating between pages automatically filters the "Missing Translations" panel to show only misses from the current route. Changing locale bumps the epoch so prior entries clear. HMR updates reset key-usage state automatically — editing a file doesn't leave stale misses behind.

**Sidecar setups** (Laravel serving assets from public/):

```ts
i18nPlugin(i18nConfig, {
  pages: ['src/pages/**/*.tsx'],
  locales: ['en', 'bg'],
  defaultLocale: 'en',
  dev: { emitPublicAssets: true },
})
```

## Data Files

For navigation, table columns, or config that references translation keys:

```ts
import { defineI18nData, i18nKey } from 'vite-bundled-i18n'

export const nav = defineI18nData([
  { href: '/', labelKey: i18nKey('global.nav.home') },
  { href: '/cart', labelKey: i18nKey('global.nav.cart') },
])
```

The AST extractor recognizes these helpers and includes referenced keys in scope analysis.

## Custom URL Resolution

```ts
createI18n({
  ...config,
  resolveUrl: (locale, type, name) => `/api/translations/${locale}/${type}/${name}`,
  requestInit: { credentials: 'include' },
})
```

`resolveUrl` controls WHERE to fetch. `requestInit` controls HOW (headers, credentials, cache).

## Cache

```ts
cache: {
  runtime: {
    strategy: 'memory',
    eviction: 'lru',
    maxNamespaces: 50,
    pinDictionaries: true,
  },
}
```

With `eviction: 'lru'`, the least recently used translations are dropped once a limit is exceeded, and loaded again when they are needed. Translations that mounted `useI18n()` components use are never dropped, even when the page needs more than the limits allow. See [API docs — `cache`](./docs/api.md#cache).

## CLI

The same steps as the Vite plugin, without Vite. Useful in CI and for other build tools:

```bash
npx vite-bundled-i18n build
```

| Command | Does |
|---------|------|
| `analyze` | Prints a summary of the keys each page uses |
| `generate` | Writes bundles, `scope-map.json` and types |
| `compile` | Writes compiled modules |
| `report` | Writes the reports |
| `build` | All of the above |
| `clean` / `rebuild` | Removes `.i18n/` / removes it and builds |
| `install-skill` | Installs the [agent skill](#agent-skill) |

It reads `i18n.config.json`. The options and the format of that file are in the [API docs](./docs/api.md#cli).

## Troubleshooting

### A key is missing from a scope bundle

After large refactors (mass `t.dynamic` migrations, sweeping renames, hook restructures), the per-file extraction cache and the downstream artifacts in `.i18n/` can drift if a build was interrupted partway through. The reliable recovery move:

```bash
npx vite-bundled-i18n clean   # rm -rf .i18n/
# then your build command, e.g.
npm run build
```

…or in one step:

```bash
npx vite-bundled-i18n rebuild --config i18n.config.json
```

If the key is _still_ missing after that, the extractor can't see it in the source. `missing.json` and the [ESLint plugin](#eslint-plugin) help to find it, and the [guide](./docs/getting-started.md#9-dynamic-keys-unsafe-patterns) lists what the extractor sees. If the key is a plain `t('…')` that a page reaches, please report a bug.

The CLI's `clean` command accepts repeatable `--extra-path` flags for project layouts that emit assets outside `.i18n/` (e.g. `--extra-path public/__i18n --extra-path public/build/__i18n`).

### Warnings about the build-stamp

Every successful build writes `.i18n/build-stamp.json` recording the plugin version, config hash, and an analysis fingerprint (route ids → scopes + sorted extracted keys). The next build reads this stamp and warns when:

- the extraction cache exists but no stamp does (a previous build never finished),
- the plugin version recorded in the stamp differs from the current version,
- the extraction-relevant config has changed since the stamp was written, or
- the extraction cache file is materially newer than the stamp (a build was interrupted, or a CLI command such as `analyze` ran since). `vite dev` keeps its own cache file and never triggers this.

The warning is one line, surfaced through Vite's logger, and never blocks the build. It exists so a stale `.i18n/` is loud rather than silent.

## Agent skill

The package ships a skill for coding agents (Codex and others that read `.agents/skills`) with setup guidance, best practices, API notes, and troubleshooting. Install it into the current app with:

```bash
npx vite-bundled-i18n install-skill
```

By default this copies the skill to `.agents/skills/vite-bundled-i18n`. Use `--global` to install into `${CODEX_HOME:-~/.codex}/skills`, `--target <skills-dir>` for a custom skills directory, and `--force` to refresh an existing copy.

## ESLint plugin

`vite-bundled-i18n/eslint` ships five rules that catch the patterns the extractor cannot see — keys reached through aliases, props, member access, or runtime concatenation. Same package, optional peer dep on `eslint >= 8`, opt in via the subpath:

```ts
// eslint.config.js (flat, ESLint 9+)
import i18n from 'vite-bundled-i18n/eslint';

export default [
  i18n.flatConfigs.recommended, // four rules at 'warn'
];
```

```js
// .eslintrc.cjs (legacy, ESLint 8)
module.exports = {
  extends: ['plugin:vite-bundled-i18n/recommended'],
};
```

The rules:

| Rule | Catches |
|------|---------|
| `no-t-dynamic` | Every `t.dynamic(...)` call — escape hatch should be the exception, not the default |
| `no-non-literal-t-arg` | `t(variable)`, `t(\`tpl\`)`, `t(cond ? a : b)` — a string literal is the only form that is fully checked and typed, and never ships keys you don't use |
| `no-renamed-t` | `const { t: translate } = useI18n()` and aliases (autofixes the destructure) |
| `no-member-access-t` | `props.t(...)`, `this.i18n.t(...)`, any `<expr>.t()` — extractor only sees bare `t` |
| `t-arg-must-exist-in-types` | `t('typo.in.namespace')` — verifies the literal against your locale JSON files |

The `recommended` preset turns the first four to `warn`. The `strict` preset turns every rule to `error` AND enables `t-arg-must-exist-in-types` (with `localesDir: 'locales'`, `defaultLocale: 'en'` defaults — override per-rule if your layout differs):

```ts
import i18n from 'vite-bundled-i18n/eslint';
export default [
  i18n.flatConfigs.strict,
  // Override the locale paths if needed:
  {
    rules: {
      'vite-bundled-i18n/t-arg-must-exist-in-types': ['error', {
        localesDir: 'i18n',
        defaultLocale: 'en-US',
      }],
    },
  },
];
```

> **Parser config.** The presets carry only `plugins` and `rules` — they don't set `languageOptions`. Pair them with your existing parser config (e.g. `@typescript-eslint/parser` for TS/TSX) the same way you would for any other ESLint plugin. The presets stay parser-agnostic so they don't force an extra peer dep on consumers who already wire up their own parser.

## Strict extraction

`bundling.strictExtraction` (v0.7+) gates the build on extraction-correctness checks. Pair it with the ESLint plugin: the lint rules block the patterns at edit time; `strictExtraction` is the CI safety net for what slipped through.

```ts
defineI18nConfig({
  localesDir: 'locales',
  bundling: {
    // Or `strictExtraction: 'warn'` for every check at the same level.
    strictExtraction: {
      mode: 'warn',
      scopeRegistration: 'error',  // page registers no useI18n('<scope>')
      missingKeys: 'error',        // t('foo.bar') references a missing locale key
      unusedKeys: 'off',           // locale key never referenced (noise on bootstrap)
      orphanDynamic: 'warn',       // dynamicKeys entry matches no route or dictionary
      // reportPath: 'reports/i18n.json', // default: .i18n/strict-extraction-report.json
    },
  },
})
```

Every build writes a structured JSON report at `<generatedOutDir>/strict-extraction-report.json` regardless of severity — CI tooling can parse `findings[]` without scraping logs. Each finding records `check`, `severity`, `message`, and a free-form `details` payload (file paths, key names, etc.).

The legacy `bundling.strictScopeRegistration` field is honored as a fallback when `strictExtraction` is not set, so existing configs keep working without changes.

> **Build-time only.** `strictExtraction` runs during `vite build` and the CLI commands that read the project. `vite dev` does not run it — to keep dev startup fast and HMR latency low, no on-edit re-audit fires. Pair `strictExtraction` with the ESLint plugin to get most of the same coverage at edit time.

## Testing

Unit tests and integration tests import from `vite-bundled-i18n/testing`. `createTestI18n` returns a synchronous instance seeded with translations you supply — no network, no pending promises, gate starts ready:

```ts
import { createTestI18n, I18nTestProvider } from 'vite-bundled-i18n/testing'
import { render, screen } from '@testing-library/react'

const i18n = createTestI18n({
  translations: {
    shared: { ok: 'OK' },
    products: { show: { title: 'Details' } },
  },
})

render(
  <I18nTestProvider instance={i18n}>
    <MyComponent />
  </I18nTestProvider>,
)
```

Options:

- `locale` — default `'en'`
- `defaultLocale` — default: same as `locale`
- `supportedLocales` — default: `[locale]`
- `passthroughMissing` — default `true`. Set `false` to have missing keys throw, turning "I forgot to seed" into a hard test failure instead of a silent key-as-value.

Every scope counts as loaded, so a component that calls `useI18n('products.show')` is `ready` on the first render, and changing the language makes no request either. To test a loading state, override that:

```ts
vi.spyOn(i18n, 'isScopeLoaded').mockReturnValue(false)
```

Vue equivalent:

```ts
import { createI18nTestPlugin } from 'vite-bundled-i18n/testing'
app.use(createI18nTestPlugin(i18n))
```

## Package Entries

| Entry | Purpose |
|-------|---------|
| `vite-bundled-i18n` | Core runtime, config helpers, `createReadinessGate`, `createScopeMapClient` |
| `vite-bundled-i18n/react` | `I18nProvider`, `useI18n`, `I18nBoundary`, `GateBoundary`, `useGate`, `DevToolbar` |
| `vite-bundled-i18n/vue` | `createI18nPlugin`, `useI18n`, `useGate` |
| `vite-bundled-i18n/vanilla` | `getTranslations`, `initI18n` |
| `vite-bundled-i18n/server` | `initServerI18n` (SSR) |
| `vite-bundled-i18n/plugin` | Vite plugin (`i18nPlugin`) |
| `vite-bundled-i18n/generated` | Generated types + `PAGE_SCOPE_MAP` / `I18nPageIdentifier` |
| `vite-bundled-i18n/testing` | `createTestI18n`, `I18nTestProvider`, `createI18nTestPlugin` |
| `vite-bundled-i18n/eslint` | ESLint plugin + `recommended` / `strict` presets (5 rules) |

## Documentation

- [Getting Started](./docs/getting-started.md)
- [API Reference](./docs/api.md)
- [Architecture](./docs/architecture.md)
- [Changelog](./CHANGELOG.md)

## Releases

Current release: **v0.9.0**. It has the same API as 0.8.0. What's new:

- **Faster** — the plugin looks at each file once per build, and dev requests share one analysis. On 200 pages, the first translation request in dev went from 1.3 s to 0.14 s.
- **Smaller** — the devtools drawer is no longer part of production bundles.
- **Fewer missing texts** — conditional and template keys, lazy imports and Vite aliases are extracted. Compiled mode falls back to JSON, failed requests are retried, and the cache no longer drops translations that are on screen.
- **Live updates in dev** — edited texts and new keys appear without a reload.
- **Content Security Policy** — compiled mode and server rendering work under a strict policy.

All changes are in the [changelog](./CHANGELOG.md).

## License

[MIT](./LICENSE)
