# Best Practices

Use this when reviewing architecture, migration quality, or long-term maintainability.

## Scope Model

- Put one literal `useI18n('scope.name')` in each route/page component that owns translated content.
- Name scopes after route identity, not component implementation details: `products.index`, `products.show`, `account.settings`.
- Keep keys fully qualified: `products.show.title`, not `title`.
- Keep shared components scope-neutral when possible. Let the page own page-specific text, or move truly shared text into dictionaries.
- Avoid calling scoped `useI18n()` deep in generic components unless that component is route-specific.

## Dictionaries

Use dictionaries for text that should be loaded before or alongside every page:

- app shell, nav, footer
- actions such as save/cancel/delete
- auth/session labels
- generic form validation
- stable product-wide vocabulary

Do not put large page-specific namespaces into dictionaries just to avoid declaring scopes. That turns route-aware bundling back into global loading.

## Static Extraction

Prefer extractor-visible code:

```ts
const { t } = useI18n('products.show');
t('products.show.title', 'Product details');
t(isNew ? 'products.show.new' : 'products.show.used'); // ships both keys
t(`products.status.${status}`); // ships all of products.status.*
```

Use templates for small groups of keys only: `` t(`products.${key}`) `` ships the whole namespace.

Avoid these patterns unless the app has explicit mitigation:

```ts
const key = `products.show.${field}`;
t(key);

const translate = t;
translate('products.show.title');

props.t('products.show.title');

t['products.show.title'];
```

Mitigations:

- Add `vite-bundled-i18n/eslint` so blind spots fail early.
- Use `i18nKey('products.show.title')` for keys in objects that several files import. A plain `as const` map is only read at the top level of the file that calls `t()`.
- Use `bundling.dynamicKeys` for a small known set of runtime-computed keys.
- Use `extraction.keyFields` for config/data objects that carry literal key strings.
- Use `extraction.hookSources` when the app wraps or re-exports `useI18n`.

## Strict Extraction

During adoption, start with warnings and make missing keys fail:

```ts
bundling: {
  strictExtraction: { mode: 'warn', missingKeys: 'error' },
}
```

For CI on mature apps, use stricter settings:

```ts
bundling: {
  strictExtraction: {
    mode: 'error',
    unusedKeys: 'warn',
  },
}
```

Strict extraction always writes `strict-extraction-report.json` under the generated output directory, or to `reportPath` if set. Prefer parsing that file in CI over scraping console output.

## Cross-Namespace Text

Default model:

- dictionaries cover shared namespaces
- page scopes cover page-owned namespaces
- cross-namespace route references should be deliberate

Use `crossNamespacePacking: true` when shared route imports legitimately reference a small amount of page-adjacent text from other namespaces and the app prefers one per-scope request over dictionary ownership.

## Runtime Loading

- Use provider-level dictionary loading for shell text.
- Use scoped hooks in page components for page bundles.
- Use `preloadScopes` sparingly for likely next pages or very small apps.
- Leave `compiled.enabled` as `'auto'` unless the app has a specific reason to force JSON fetches or compiled modules.
- Use `requestInit` for credentials/headers and `resolveUrl` for custom URL topology.

## Generated Artifacts

- Treat `.i18n/` as generated output by default.
- Keep `typesOutPath` somewhere TypeScript can resolve. If generated types live outside source, add a `paths` alias for `vite-bundled-i18n/generated`.
- Do not hand-edit generated files.
- Use `rebuild` after large refactors or interrupted builds.

## ESLint

Recommended adoption path:

1. Add `vite-bundled-i18n/eslint` recommended preset.
2. Fix warnings for dynamic keys, renamed `t`, prop-passed `t`, and member access.
3. Switch to strict preset when locales are stable.
4. Override `t-arg-must-exist-in-types` options when locale layout differs from `locales/en`.

## Tests

- Use `createTestI18n()` and `I18nTestProvider` instead of booting the real Vite plugin in component tests.
- Seed only the resources needed by the component under test.
- Scopes count as loaded: `useI18n('products.show')` is `ready` on the first render, without a request. For a loading state, use `vi.spyOn(i18n, 'isScopeLoaded').mockReturnValue(false)`.
- Use `passthroughMissing: false` for tests that should catch incomplete fixtures.
- For integration/e2e, assert that built `__i18n` assets exist and that a page with a non-dictionary scope loads its page text.

## Migration Strategy

1. Add package config, plugin wiring, and runtime provider.
2. Move global/shared text into dictionaries.
3. Add route-level scopes and literal `t()` calls.
4. Generate types and fix key errors.
5. Add ESLint recommended preset.
6. Enable strict extraction warnings.
7. Move to strict CI only after the app is clean.
