---
name: vite-bundled-i18n
description: Use when adding, migrating, configuring, debugging, or reviewing vite-bundled-i18n in a consumer Vite app. Covers the Vite plugin, React/Vue/vanilla/runtime setup, route scopes, dictionaries, generated types, ESLint rules, strict extraction, devtools, testing, stale bundle recovery, package entries, and CLI workflows.
---

# Vite Bundled i18n

## Workflow

1. Inspect the consumer app before editing:
   - package manager and scripts
   - Vite config and framework adapter
   - route/page entry patterns
   - locale folder shape and default locale
   - existing i18n wrappers, tests, and ESLint config

2. Read only the references needed for the task:
   - `references/setup.md` for first install, migration, Vite config, runtime providers, and generated types.
   - `references/api-reference.md` for public package entries, hooks, providers, CLI commands, and config fields.
   - `references/best-practices.md` for route scopes, dictionaries, dynamic keys, strict extraction, testing, and CI.
   - `references/troubleshooting.md` for missing keys, stale bundles, dev/prod drift, type generation, and sidecar deploys.

3. Prefer the package's public entrypoints over internal imports:
   - `vite-bundled-i18n`
   - `vite-bundled-i18n/plugin`
   - `vite-bundled-i18n/react`
   - `vite-bundled-i18n/vue`
   - `vite-bundled-i18n/vanilla`
   - `vite-bundled-i18n/server`
   - `vite-bundled-i18n/testing`
   - `vite-bundled-i18n/eslint`
   - `vite-bundled-i18n/generated`

4. Keep runtime and plugin config in sync. Define shared config once with `defineI18nConfig()`, import it into both the app runtime and `vite.config.ts`, and keep runtime-only fields such as `locale`, `defaultLocale`, and `supportedLocales` in the `createI18n()` call.

5. Validate behavior after changes:
   - run the app's typecheck/lint/test scripts when present
   - run `npx vite-bundled-i18n build --config i18n.config.json` for CLI-driven projects
   - run the app's `vite build` path for plugin-driven projects
   - use `npx vite-bundled-i18n rebuild --config i18n.config.json` when cache/artifact drift is suspected

## Implementation Guardrails

- Use literal `useI18n('scope.name')` calls in route/page components so the extractor can map keys to bundles.
- Keep translation keys fully qualified, for example `products.show.title`.
- Do not hide `t()` behind aliases, prop-passed translators, or member access. Those calls are not extracted.
- A template such as `` t(`orders.status.${status}`) `` ships every key that fits it. Write it inside `t()`, start it with the namespace, and keep it to small groups of keys. Declare other runtime keys in `bundling.dynamicKeys`.
- Put app-wide labels, navigation, actions, and shell text in dictionaries. Put page-specific text in page scopes.
- Add `vite-bundled-i18n/eslint` rules when the app uses ESLint. Use `recommended` during adoption and `strict` once locale layout is stable.
- Treat generated files and `.i18n/` artifacts as build output unless the consumer app has a deliberate checked-in artifact workflow.
- For React, wrap the app with `I18nProvider` and call `useI18n(scope)` in page-level components. For Vue, install `createI18nPlugin(instance)` before mounting and call `useI18n(scope)` inside components.

## Consumer Command

This package ships this skill so consumers can install it into their app:

```bash
npx vite-bundled-i18n install-skill
```

Default destination is `.agents/skills/vite-bundled-i18n` in the current project. Use `--global` for `${CODEX_HOME:-~/.codex}/skills`, `--target <skills-dir>` for a custom skills directory, and `--force` to refresh an existing copy.
