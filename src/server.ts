import { createI18n } from './core/createI18n';
import { createTranslations } from './core/getTranslations';
import { SERVER_DATA_ATTRIBUTE, type ServerData } from './core/server-data';
import type {
  I18nConfig,
  I18nInstance,
  NestedTranslations,
  Translations,
} from './core/types';

/**
 * Applies pre-loaded resources to an i18n instance.
 * Used internally by React and Vue adapters for auto-hydration.
 */
export function applyServerResources(
  instance: I18nInstance,
  resources: Record<string, NestedTranslations>,
  locale = instance.getLocale(),
): void {
  for (const [namespace, data] of Object.entries(resources)) {
    instance.addResources(locale, namespace, data);
  }
}

/**
 * Serializes translation resources into a `<script>` tag for the page.
 *
 * It holds JSON and no code, so browsers have nothing to run and a Content
 * Security Policy has nothing to block. The package reads it in the browser
 * and sets `window.__I18N_RESOURCES__` (see `core/server-data.ts`).
 */
function serializeResources(data: ServerData): string {
  // `<` could end the tag or start a comment in it.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<script type="application/json" ${SERVER_DATA_ATTRIBUTE}>${json}</script>`;
}

/**
 * Server-side i18n initialization. Creates an instance, loads dictionaries
 * and optional scope, and returns everything needed for SSR.
 *
 * @example
 * ```ts
 * const { translations, scriptTag } = await initServerI18n(config, 'products.show');
 * const html = renderToString(<App translations={translations} />);
 * // Inject scriptTag into the HTML <head> or <body>
 * ```
 */
export async function initServerI18n(
  config: I18nConfig,
  scope?: string,
  locale?: string,
): Promise<{
  translations: Translations;
  scriptTag: string;
  instance: I18nInstance;
}> {
  const instance = createI18n(locale ? { ...config, locale } : config);
  const activeLocale = instance.getLocale();

  await instance.loadAllDictionaries(activeLocale);
  if (scope) {
    await instance.loadScope(activeLocale, scope);
  }

  // The instance is fresh, so everything it holds was loaded for this render.
  // A scope bundle can carry keys from other namespaces, and the client won't
  // request the scope again once it is marked as loaded.
  const resources: Record<string, NestedTranslations> = {};
  for (const namespace of instance.getLoadedNamespaces(activeLocale)) {
    const data = instance.getResource(activeLocale, namespace);
    if (data) {
      resources[namespace] = data;
    }
  }

  return {
    translations: createTranslations(instance, activeLocale),
    scriptTag: serializeResources({
      locale: activeLocale,
      resources,
      scopes: scope ? [scope] : [],
      dictionaries: instance.getDictionaryNames(),
    }),
    instance,
  };
}
