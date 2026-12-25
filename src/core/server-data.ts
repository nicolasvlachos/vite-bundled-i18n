import type { I18nInstance, NestedTranslations } from './types';

/** What the server puts in the page for the first render in the browser. */
export interface ServerData {
  locale: string;
  resources: Record<string, NestedTranslations>;
  scopes?: string[];
  dictionaries?: string[];
}

/** Marks the `<script>` with the data, so the page can find it. */
export const SERVER_DATA_ATTRIBUTE = 'data-i18n-resources';

type PageWindow = Window & { __I18N_RESOURCES__?: ServerData };

/** Scripts whose data was used. They stay in the page, because React compares it with its own output. */
const used = new WeakSet<Element>();

/**
 * Sets `window.__I18N_RESOURCES__` from the server's `scriptTag`.
 *
 * The tag can't do that itself: it would need inline code, which a Content
 * Security Policy blocks unless it has the page's nonce.
 */
export function exposeServerData(): void {
  if (typeof document === 'undefined') return;
  const page = window as PageWindow;
  if (page.__I18N_RESOURCES__) return;

  const scripts = [...document.querySelectorAll(`script[${SERVER_DATA_ATTRIBUTE}]`)].filter((script) => !used.has(script));
  const last = scripts.at(-1);
  if (!last) return;

  try {
    page.__I18N_RESOURCES__ = JSON.parse(last.textContent ?? '') as ServerData;
  } catch {
    // The browser is still receiving it. The next call gets the rest.
    return;
  }
  for (const script of scripts) used.add(script);
}

/** The server's data for this page, once. Whoever takes it adds it to an instance. */
export function takeServerData(): ServerData | undefined {
  if (typeof window === 'undefined') return undefined;
  exposeServerData();
  const page = window as PageWindow;
  const data = page.__I18N_RESOURCES__;
  if (data) delete page.__I18N_RESOURCES__;
  return data;
}

/** Adds the server's data to an instance, as if it had been loaded here. */
export function hydrate(
  instance: I18nInstance,
  { locale, resources, scopes = [], dictionaries = [] }: ServerData,
): void {
  for (const [namespace, data] of Object.entries(resources)) {
    instance.addResources(locale, namespace, data);
  }
  for (const scope of scopes) instance.markScopeLoaded(locale, scope);
  for (const dictionary of dictionaries) instance.markDictionaryLoaded(locale, dictionary);
}
