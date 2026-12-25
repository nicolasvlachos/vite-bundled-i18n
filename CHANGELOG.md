# Changelog

All notable changes to this project will be documented in this file.

This project follows semantic versioning where possible.

## 0.9.0 - 2026-12-25

### Performance

- The project walk looks at each file once instead of once per route. On a 200-page, 600-component project it went from 1.6 s to 0.2 s with a warm cache and from 2.4 s to 1.4 s cold.
- Dev server: bundles, scope map and diagnostics share one walk of the project. On the same project the first translation request went from 1.3 s to 0.14 s. After an edit that uses another key, the bundle request went from 1.3 s to 0.4 s and the scope map from 1.4 s to 2 ms.
- `vite.config.ts` loads faster: TypeScript is only loaded when a file has to be parsed. Importing `vite-bundled-i18n/plugin` went from ~150 ms to ~25 ms.
- Reports with thousands of missing keys are written in 0.1–0.2 s instead of 2–3 s, with the same content.
- Dictionaries are requested in parallel. They are still applied in declaration order.
- React: when translations load, `useI18n` components re-render only if a text they show changed.
- The runtime is smaller, with the fixes below included. In production after gzip, `createI18n` went from 5.2 to 4.7 kB, and with React from 6.4 to 6.3 kB. With Vue it is still 6.1 kB. The devtools drawer is no longer part of production bundles, so React with `<DevToolbar>` went from 12.2 to 6.4 kB and `initI18n` from 11.3 to 5.1 kB.

### Fixed

- Compiled mode: switching away from a locale and back, or `changeLocale` with the active locale, no longer shows raw keys.
- Compiled mode: server-rendered translations and `addResources` are used. A compiled module that can't be loaded falls back to its JSON bundle.
- A line break (or U+2028/U+2029) in a translation no longer breaks its compiled module.
- Keys in components imported through `tsconfig` `paths` without `baseUrl`, with an explicit extension, or with `import()`/`lazy()` are shipped.
- Keys in components imported through `resolve.alias` in the Vite config, or by a path from the project root (`/src/…`), are shipped. Before, aliases had to be in `tsconfig` too. Aliases added by other plugins count. The CLI and `emitI18nBuildArtifacts()` read them from the Vite config.
- Compiled mode works under a Content Security Policy without `'unsafe-eval'`. The manifest is loaded with a plain `import()` instead of `new Function`.
- Server rendering: `scriptTag` works under a Content Security Policy that forbids inline scripts, without a nonce. It holds JSON now instead of code.
- Compiled mode works with `base: './'`. The manifest was looked for in `assets/__i18n/`, so those apps always fell back to JSON.
- `t(cond ? 'a.b' : 'a.c')`, `tryGet`, `has`, `exists`, `get` and `require` are extracted. Template and concatenated keys such as `` t(`orders.status.${s}`) `` ship every matching key in JSON bundles too, not only in compiled modules, and in dev as in production.
- Editing a source file during `vite dev` no longer removes keys from the next build. Dev has a cache file of its own now, saved while the server runs, so Ctrl+C keeps it.
- Saving a locale file updates the open page. The published build had lost `import.meta.hot`, so updates never arrived.
- A key used for the first time during `vite dev` appears without a page reload.
- During such an update the page keeps its current texts until the new ones have arrived, also when a request fails. A locale file with a syntax error is named in the terminal, and its last valid version stays in use.
- React and Vue: with a cache limit below what the page uses, components no longer evict each other's translations, which made text disappear and could request the same bundles again without end. Eviction now leaves alone what mounted components use, so the cache can be over its limits while a page needs it.
- When language switches overlap, the last one wins, not the slowest.
- Translation requests are retried twice after network errors and 408, 429, 502, 503 or 504 responses.
- Vue templates that only use `t()` update when translations arrive.
- `vite-bundled-i18n/testing` can be imported with only React or only Vue installed. It failed unless both were.
- `createTestI18n()`: a component with its own scope, such as `useI18n('products.show')`, is `ready` on the first render. It requested the scope and stayed on its loading state.
- `vite-bundled-i18n/testing` comes with its type definitions. Importing it failed in strict TypeScript projects.
- `strictExtraction.reportPath` is used. The report always went to `.i18n/` before.

### Documentation

- The API reference covers the CLI, `cache`, `compiled`, `strictExtraction` and the devtools, and lists all instance methods. The guide says more precisely which keys are extracted.

### Compatibility

- No changes to the public API, generated URLs or option defaults. Bundles gain the keys that were missing before (see Fixed); apart from that, emitted bytes are the same.
- `scriptTag` no longer sets `window.__I18N_RESOURCES__` by itself. The package does when it is imported in the browser, so code that imports it first can read the global as before. An inline script right after the tag can't.
- `vite-bundled-i18n/testing` uses top-level await, so `require()` can no longer load it. Use `import`.
- A `createTestI18n()` instance never makes requests, so `loadScope` and `loadNamespaces` no longer reach a mocked `fetch`. Tests of loading states can make `isScopeLoaded` return `false`, or use `createI18n()`.
- The extraction cache format changed (`extraction-v3.json`). The first run after upgrading rebuilds it.

## 0.8.0 - 2026-12-05

### Performance

- `vite build` emit step (`closeBundle`) is about 20× faster on large apps; output is byte-identical. Each locale file is now read, parsed and flattened once per build, shared by JSON bundles, compiled modules and reports. Before, `compileAll` rebuilt every locale's full key map once per scope. In a 2-locale × 45-namespace × 200-scope benchmark (`scripts/benchmark-build.ts`), the emit went from 5.4 s to 0.25 s, `compileAll` from 5.3 s to 0.12 s, and locale file reads from 20,182 to 90.
- Dev server: saving a locale file re-emits only the files that can contain that namespace (its `_scope` file, scopes that pack it as a cross-namespace extra, and matching dictionaries). Generated types are rebuilt only when keys or `{{placeholders}}` in the default locale change. A value-only save went from ~0.5–1 s to a few milliseconds. Emitted dev files are no longer deleted and rewritten on refresh, so pages can't hit a missing file mid-refresh. Parsed locale files are cached per dev server and re-validated by mtime and size.

### Added

- `compiled: { enabled }` in the shared config (`defineI18nConfig`). Spread into `createI18n()` it sets the runtime switch as before. The build plugin now reads it too: `compiled: { enabled: false }` skips writing compiled modules (`emitCompiled` still overrides it either way). If you don't use compiled mode, setting it once makes builds much faster.
- `prettyBundles` build option. `false` writes minified translation bundle JSON: identical content after `JSON.parse`, roughly 20–30% fewer raw bytes (about 10% after gzip). Defaults to `true` (unchanged output) for now.

### Fixed

- A build that writes no compiled output now injects `__VITE_I18N_COMPILED_MANIFEST__` as `null`. Runtimes with `compiled.enabled` unset or `'auto'` fetch JSON bundles instead of trying to import a `manifest.js` that was never written, including when the URL would be derived from `publicBase` or `resolveUrl`. `enabled: true`, an explicit `manifestUrl` or `loadManifest` still opt in.
- `pruneNamespace` no longer writes into its input when one used key is a subtree of another (`a` and `a.b`). The writes were value-identical, so output is unchanged.

### Compatibility

- No changes to generated URLs, emitted bytes (unless you opt into `prettyBundles: false`) or existing option defaults. New config fields are optional.
- Bundle URLs are not content-hashed. Serve `__i18n/` with revalidation (for example `Cache-Control: no-cache` with ETags) or a short `max-age`, so a deploy's new bundles are picked up. Switching `prettyBundles` changes only formatting, so a cached pretty file and a new minified one parse to the same content.

## 0.7.3 - 2026-06-12

### Added

- CLI `generate` and `build` now emit `scope-map.json` alongside generated i18n bundles, matching the Vite build artifact shape.
- Regression coverage for helper-based key extraction, CLI scope-map output, and published package metadata.

### Fixed

- Extractor now detects translation keys inside helper functions that receive `t` and call it with `as const` object or string enum members, including dynamic element access such as `t(KEYS[status])`.
- Published `vite-bundled-i18n/generated` fallback types now include `I18nPageIdentifier` and `PAGE_SCOPE_MAP`, matching the runtime shim.
- `vite-bundled-i18n/plugin` can be imported from a fresh package install because `typescript` is now shipped as a runtime dependency.

### Compatibility

- No public API, generated URL, config field, or import path changes.
