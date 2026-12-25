import { useContext, useEffect } from 'react';
import { I18nContext } from './context';
import { isDevRuntime } from '../core/runtime-env';
import type { I18nDevtoolsHandle, I18nDevtoolsOptions } from '../devtools/mountDevtools';

export type DevToolbarProps = I18nDevtoolsOptions;

/**
 * React convenience wrapper around the framework-neutral i18n devtools drawer.
 *
 * Mounts nothing in production and returns `null`. The actual UI is rendered
 * by the vanilla DOM devtools layer so it can be shared across React, Vue,
 * and vanilla JS apps. That layer is loaded on demand, so production bundles
 * don't pay for it.
 */
export function DevToolbar({
  mountTarget,
  getCurrentPath,
  getCurrentScope,
}: DevToolbarProps = {}) {
  const ctx = useContext(I18nContext);
  const instance = ctx?.instance;

  useEffect(() => {
    // Written out here, not behind a helper: production builds replace the flag
    // with `false` and leave the drawer out.
    if (!(typeof __VITE_I18N_DEVBAR__ !== 'undefined' ? __VITE_I18N_DEVBAR__ : isDevRuntime())) return;
    if (!instance) return;

    let handle: I18nDevtoolsHandle | undefined;
    let unmounted = false;

    void import('../devtools/mountDevtools').then(({ mountI18nDevtools }) => {
      if (unmounted) return;
      handle = mountI18nDevtools(instance, {
        mountTarget,
        getCurrentPath,
        getCurrentScope,
      });
    });

    return () => {
      unmounted = true;
      handle?.destroy();
    };
  }, [
    getCurrentPath,
    getCurrentScope,
    instance,
    mountTarget,
  ]);

  return null;
}
