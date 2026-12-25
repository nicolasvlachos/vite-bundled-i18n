# Changelog

All notable changes to this project will be documented in this file.

This project follows semantic versioning where possible. Entries under
`Unreleased` are changes on `main` that have not been published yet.

## Unreleased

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
