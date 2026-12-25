import type { I18nInstance } from '../core/types';
import {
  mountI18nDevtools as mount,
  type I18nDevtoolsHandle,
  type I18nDevtoolsOptions,
} from './mountDevtools';

/*
 * The public export, as a module of its own. `DevToolbar` and `initI18n` load
 * the drawer with `import()`, which only splits it off when no module in use
 * imports it statically. A re-export in the entry points would be such an
 * import, and put the whole drawer in production bundles.
 */

/**
 * Mount the i18n devtools drawer onto the DOM.
 *
 * Creates a floating toggle button and a side-panel `<dialog>` that reads
 * all diagnostics from the live i18n instance — no server fetching required.
 *
 * Returns a handle with `destroy()` and `refresh()` methods. In production
 * or when the devbar is disabled via `__VITE_I18N_DEVBAR__`, returns a
 * no-op handle.
 *
 * @param instance - The i18n runtime instance to inspect.
 * @param options  - Optional configuration (mount target, path/scope getters).
 * @returns A handle to control or tear down the devtools drawer.
 */
export function mountI18nDevtools(
  instance: I18nInstance,
  options: I18nDevtoolsOptions = {},
): I18nDevtoolsHandle {
  return mount(instance, options);
}
