// `testing.ts` loads this file in apps without React too. There Vite replaces
// React with an empty object, and importing a name from that fails the build.
import React from 'react';
import type { I18nInstance } from '../core/types';

/**
 * Context value passed from I18nProvider to consumers.
 *
 * Holds only what rarely changes. Updates to translations reach components
 * through the subscription in `useI18n`, so that loading a bundle doesn't
 * re-render every consumer.
 */
export interface I18nContextValue {
  instance: I18nInstance;
  dictsReady: boolean;
}

/**
 * React context for the i18n instance.
 *
 * Provided by `I18nProvider`, consumed by `useI18n`.
 * The default value is `null` — using `useI18n` outside of a provider
 * will throw a descriptive error.
 */
export const I18nContext = React.createContext<I18nContextValue | null>(null);
