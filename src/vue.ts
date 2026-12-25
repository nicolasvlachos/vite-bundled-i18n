import {
  inject,
  ref,
  shallowRef,
  onMounted,
  onUnmounted,
  type Plugin,
  type InjectionKey,
  type Ref,
} from 'vue';
import { createTranslationSubscription } from './core/translation-subscription';
import { resolveArgs } from './core/args';
import { hydrate, takeServerData } from './core/server-data';
import type {
  I18nInstance,
  TFunction,
  TryTFunction,
  RequireTFunction,
  HasKeyFunction,
  Translations,
} from './core/types';

const I18N_INJECTION_KEY: InjectionKey<I18nInstance> = Symbol('vite-bundled-i18n');

/**
 * Creates a Vue plugin that provides the i18n instance to all components.
 */
export function createI18nPlugin(instance: I18nInstance): Plugin {
  return {
    install(app) {
      // Auto-hydrate from the server's data in the page
      const serverData = takeServerData();
      if (serverData) hydrate(instance, serverData);

      app.provide(I18N_INJECTION_KEY, instance);
    },
  };
}

export interface UseI18nReturn {
  t: TFunction;
  get: TFunction;
  has: HasKeyFunction;
  exists: HasKeyFunction;
  tryGet: TryTFunction;
  require: RequireTFunction;
  translations: Ref<Translations>;
  ready: Ref<boolean>;
  locale: Ref<string>;
}

/**
 * Vue composable for accessing translations.
 *
 * Without a scope, accesses dictionary translations only.
 * With a scope, loads the scope bundle and dictionaries.
 *
 * Every returned helper is reactive: templates that call `t()`, `has()` or
 * `tryGet()` update when the locale or one of their translations changes.
 */
export function useI18n(scope?: string): UseI18nReturn {
  const instance = inject(I18N_INJECTION_KEY);

  if (!instance) {
    throw new Error(
      'vite-bundled-i18n: useI18n() must be used in a component with the i18n plugin installed. ' +
        'Call app.use(createI18nPlugin(instance)) before mounting.',
    );
  }

  // Tag translate() calls from this component with the scope so the devtools
  // panel can filter misses from previous routes.
  instance.setActiveScope(scope);

  const subscription = createTranslationSubscription(instance, scope);
  // Reading this inside a helper is what makes templates react to changes.
  const snapshot = shallowRef(subscription.getSnapshot());

  const locale = ref(snapshot.value.locale);

  const computeReady = () => {
    const loaded = instance.getLoadedDictionaries(locale.value);
    // The scope first, so it is always looked at. That counts as using it,
    // which eviction goes by.
    return (!scope || instance.isScopeLoaded(locale.value, scope))
      && instance.getDictionaryNames().every((name) => loaded.includes(name));
  };

  const ready = ref(computeReady());
  const translations = shallowRef<Translations>(snapshot.value.translations);

  function refresh() {
    const next = subscription.getSnapshot();
    if (next !== snapshot.value) {
      snapshot.value = next;
      locale.value = next.locale;
      translations.value = next.translations;
    }
    ready.value = computeReady();
  }

  let unsubscribe: (() => void) | undefined;

  onMounted(() => {
    unsubscribe = subscription.subscribe(refresh);
    // Anything that loaded between setup and mount.
    refresh();

    Promise.all([
      instance.loadAllDictionaries(locale.value),
      scope && instance.loadScope(locale.value, scope),
    ]).then(refresh, refresh);
  });

  onUnmounted(() => unsubscribe?.());

  // Route through resolveArgs so `t('key', 'fallback')` and
  // `t('key', { n: 1 })` disambiguate the same way React's translator does.
  // Without this the second arg would always be passed positionally as
  // `params`, turning a fallback string into invalid params.
  const t: TFunction = ((...args: unknown[]) => {
    const { key, params, fallback } = resolveArgs(args as Parameters<typeof resolveArgs>[0]);
    return snapshot.value.instance.translate(locale.value, key, params, fallback);
  }) as TFunction;
  // `t.dynamic` shares runtime behavior with `t` — the only difference is
  // the type contract (accepts any string instead of the TranslationKey
  // union). Attach explicitly since we build `t` inline here rather than
  // going through `createTranslations`.
  t.dynamic = t as TFunction['dynamic'];

  const has: HasKeyFunction = (key: string) => {
    return snapshot.value.instance.hasKey(locale.value, key);
  };

  const tryGet = (key: string, params?: Record<string, unknown>) =>
    snapshot.value.instance.tryTranslate(locale.value, key, params);

  const require_ = (key: string, params?: Record<string, unknown>) => {
    const result = tryGet(key, params);
    if (result === undefined) {
      throw new Error(`vite-bundled-i18n: Missing required translation key "${key}"`);
    }
    return result;
  };

  return {
    t,
    get: t,
    has,
    exists: has,
    tryGet: tryGet as TryTFunction,
    require: require_ as RequireTFunction,
    translations,
    ready,
    locale,
  };
}

/**
 * Composable exposing the i18n readiness gate. Returns reactive `ready`
 * and `pendingCount` refs that track outstanding `loadScope()` calls.
 *
 * ```vue
 * <script setup>
 * const { ready, pendingCount } = useGate();
 * </script>
 *
 * <template>
 *   <div v-if="!ready">Loading {{ pendingCount }} scope(s)…</div>
 *   <RouterView v-else />
 * </template>
 * ```
 */
export function useGate(): { ready: Ref<boolean>; pendingCount: Ref<number> } {
  const instance = inject(I18N_INJECTION_KEY);
  if (!instance) {
    throw new Error(
      'vite-bundled-i18n: useGate() must be used in a component with the i18n plugin installed. ' +
        'Call app.use(createI18nPlugin(instance)) before mounting.',
    );
  }

  const gate = instance.gate;
  const ready = ref(gate.ready);
  const pendingCount = ref(gate.pendingCount);

  let unsub: (() => void) | undefined;
  onMounted(() => {
    unsub = gate.subscribe(() => {
      ready.value = gate.ready;
      pendingCount.value = gate.pendingCount;
    });
  });
  onUnmounted(() => { unsub?.(); });

  return { ready, pendingCount };
}

// Core API re-exports
export { createI18n } from './core/createI18n';
export { defineI18nConfig } from './core/config';
export { defineI18nData, i18nKey } from './core/data';
export { t, hasKey, scopedT, setGlobalInstance } from './core/t';
export { getTranslations } from './core/getTranslations';
export { mountI18nDevtools } from './devtools';

// Types
export type {
  I18nSharedConfig,
} from './core/config';
export type {
  NestedTranslations,
  I18nConfig,
  I18nInstance,
  DictionaryConfig,
  CacheConfig,
  CompiledConfig,
  I18nKeyMap,
  TranslationKey,
  TFunction,
  ScopedTFunction,
  KeyUsageEntry,
} from './core/types';
export type {
  I18nDevtoolsHandle,
  I18nDevtoolsOptions,
} from './devtools/mountDevtools';
