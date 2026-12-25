import type { InjectionKey, Plugin } from 'vue';
import { hydrate, takeServerData } from './core/server-data';
import type { I18nInstance } from './core/types';

// Only types from Vue here: `testing.ts` imports this file in apps that don't
// have Vue installed.

export const I18N_INJECTION_KEY: InjectionKey<I18nInstance> = Symbol('vite-bundled-i18n');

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
