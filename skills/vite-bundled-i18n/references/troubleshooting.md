# Troubleshooting

Use this when a consumer app has missing translations, stale bundles, type errors, or dev/build differences.

## Missing Key in a Page Bundle

First recover from generated-artifact drift:

```bash
npx vite-bundled-i18n rebuild --config i18n.config.json
```

For plugin-driven apps, also run the app's normal build after cleaning:

```bash
npx vite-bundled-i18n clean
npm run build
```

If the key is still missing, inspect source patterns:

- Is the page matched by `pages`?
- Does the page call `useI18n('scope.name')` with a literal scope?
- Is the key passed to `t()` as a literal string, or as a template that starts with the namespace?
- Is the key in the default locale namespace file?
- Is the namespace page-owned, dictionary-owned, or packed through `crossNamespacePacking`?
- Is a wrapper hook listed in `extraction.hookSources`?
- Is a config object field listed in `extraction.keyFields`?
- Is a runtime-computed key listed in `bundling.dynamicKeys`?

## Page Registers No Scope

Add a literal scoped hook to the page component:

```ts
const { t, ready } = useI18n('products.show');
```

Dictionary-only components can use `useI18n()` without a scope, but route/page components that own translated page text should declare a scope.

## Dynamic Keys

Static extraction cannot infer arbitrary runtime strings. Replace dynamic construction with a literal map when possible:

```ts
const statusKeys = {
  active: 'status.active',
  pending: 'status.pending',
  failed: 'status.failed',
} as const;
```

If runtime construction is unavoidable, declare the keys:

```ts
bundling: {
  dynamicKeys: ['status.active', 'status.pending', 'status.failed'],
}
```

## Dev Works, Build Fails

Check for extraction blind spots that dev fallback may hide:

- renamed or aliased `t`
- `t` passed through props
- member access such as `t[key]`
- non-literal keys
- page glob misses
- wrapper hooks missing from `extraction.hookSources`
- components imported through a custom resolver plugin; aliases in the Vite config and `tsconfig` `paths` are followed

Enable ESLint recommended rules and strict extraction warnings, then rebuild.

## Build Works, Dev Fails

Check dev-specific output and URL behavior:

- Dev normally serves bundles through Vite middleware at `/__i18n/...`.
- Sidecar setups that need physical files should use `dev.emitPublicAssets: true`.
- If the app is served under a subdirectory, confirm Vite `base`, runtime `publicBase`, or `resolveUrl` matches the deployed URL shape.
- If credentials or headers are needed for translation fetches, set `requestInit`.

## Old Translations After a Deploy

Bundle URLs have no content hash. Serve `__i18n/` with revalidation (`Cache-Control: no-cache` with ETags) or a short `max-age`.

## Blocked by a Content Security Policy

Neither mode needs `'unsafe-eval'` or inline scripts. Allow the origin that serves `__i18n/` in `script-src` (compiled modules) and in `connect-src` (JSON).

## Generated Types Are Missing

Confirm the plugin has run and `typesOutPath` points where TypeScript expects:

```ts
i18nPlugin(i18nConfig, {
  typesOutPath: 'src/i18n/generated.ts',
});
```

Add a paths alias if needed:

```json
{
  "compilerOptions": {
    "paths": {
      "vite-bundled-i18n/generated": ["./src/i18n/generated.ts"]
    }
  }
}
```

Do not import generated internals by relative paths from package `dist/`.

## Stale Cache or Interrupted Build

Use:

```bash
npx vite-bundled-i18n clean
npx vite-bundled-i18n build --config i18n.config.json
```

or:

```bash
npx vite-bundled-i18n rebuild --config i18n.config.json
```

Use `--extra-path public/__i18n` or `--extra-path public/build/__i18n` if the app emits dev or sidecar assets outside `.i18n/`.

## Need Fresh Skill Docs in a Consumer App

Run:

```bash
npx vite-bundled-i18n install-skill --force
```

Use `--global` to refresh the user-level Codex skill instead of the current project's `.agents/skills` copy.
