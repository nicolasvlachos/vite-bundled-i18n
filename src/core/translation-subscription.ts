import { createTranslations } from './getTranslations';
import { inferNamespace } from './resolver';
import type { I18nInstance, Translations } from './types';

/**
 * Lets the React and Vue adapters update a component only when something it
 * shows has changed. Every lookup made through a component's translator is
 * remembered together with its result; when resources change, the component
 * updates only if one of those results is different now.
 */

/** Reports a namespace that is needed. Without a name, the dictionaries are. */
type ReportUse = (locale: string, namespace: string) => void;

/** What an instance and this module share about one another. */
export interface LookupSource {
  /** Set here. Sees every lookup, see {@link getInstanceChanges}. */
  observe?: (locale: string, key: string) => void;
  /** Everything mounted reports what it needs, so eviction can leave it alone. */
  users: Set<(report: ReportUse) => void>;
  /** Set here, when the first component is created. */
  changes?: InstanceChanges;
}

const sources = new WeakMap<I18nInstance, LookupSource>();

/** Lookups made by this module itself, or already attributed to a component. */
let attributedDepth = 0;

function attributed<T>(lookup: () => T): T {
  attributedDepth += 1;
  try {
    return lookup();
  } finally {
    attributedDepth -= 1;
  }
}

/** Called by `createI18n()`. */
export function registerLookupSource(instance: I18nInstance, source: LookupSource): void {
  sources.set(instance, source);
}

/** Registers something that is mounted, until the returned function is called. */
export function addUser(instance: I18nInstance, user: (report: ReportUse) => void): () => void {
  const users = sources.get(instance)?.users;
  users?.add(user);
  return () => {
    users?.delete(user);
  };
}

interface LookupLog {
  record(locale: string, key: string): void;
  isEmpty(): boolean;
  hasChanged(): boolean;
  /** Reports where the texts came from. */
  report(report: ReportUse): void;
}

/** The text, and whether it is from this locale instead of the default one. */
type LookupResult = [value: string | undefined, exists: boolean];

function createLookupLog(instance: I18nInstance): LookupLog {
  /** locale → key → the result at the time of the lookup. */
  const results = new Map<string, Map<string, LookupResult>>();

  const read = (locale: string, key: string): LookupResult => attributed(() => [
    instance.tryTranslate(locale, key as never),
    instance.hasKey(locale, key),
  ]);

  return {
    record(locale, key) {
      let keys = results.get(locale);
      if (!keys) results.set(locale, keys = new Map());
      if (!keys.has(key)) keys.set(key, read(locale, key));
    },

    isEmpty: () => results.size === 0,

    hasChanged() {
      for (const [locale, keys] of results) {
        for (const [key, [value, exists]] of keys) {
          const now = read(locale, key);
          if (now[0] !== value || now[1] !== exists) return true;
        }
      }
      return false;
    },

    report(report) {
      for (const [locale, keys] of results) {
        for (const [key, [value, exists]] of keys) {
          report(value === undefined || exists ? locale : instance.config.defaultLocale, inferNamespace(key));
        }
      }
    },
  };
}

/** Change counters shared by every component that uses the same instance. */
interface InstanceChanges {
  /** Bumped on every resource or locale change. */
  revision: number;
  /** Bumped when a change affects lookups that can't be tied to a component. */
  sharedRevision: number;
}

function getInstanceChanges(instance: I18nInstance): InstanceChanges {
  const source: LookupSource = sources.get(instance) ?? { users: new Set() };
  if (source.changes) return source.changes;

  const changes: InstanceChanges = source.changes = { revision: 0, sharedRevision: 0 };
  sources.set(instance, source);

  let sharedLog = createLookupLog(instance);
  // Lookups that bypass the component translators: the global `t()`,
  // `getTranslations()` and `instance.translate()`. They can't be tied to one
  // component, so a change to any of them updates all components.
  source.observe = (locale, key) => {
    if (attributedDepth === 0) sharedLog.record(locale, key);
  };

  // Registered before any component subscribes, so the counters are up to date
  // by the time component listeners run. Lives as long as the instance.
  instance.onResourcesChange(() => {
    changes.revision += 1;
    if (sharedLog.hasChanged()) {
      changes.sharedRevision += 1;
      sharedLog = createLookupLog(instance);
    }
  });
  instance.onLocaleChange(() => {
    changes.revision += 1;
  });

  return changes;
}

export interface TranslationSnapshot {
  locale: string;
  /** Whether the subscribed scope is loaded. `true` without a scope. */
  scopeReady: boolean;
  translations: Translations;
  /** The instance, with lookups attributed to the subscribing component. */
  instance: I18nInstance;
}

export interface TranslationSubscription {
  subscribe(listener: () => void): () => void;
  /** Returns the same object until something the component uses has changed. */
  getSnapshot(): TranslationSnapshot;
}

/** Creates the subscription behind one `useI18n()` call. */
export function createTranslationSubscription(
  instance: I18nInstance,
  scope?: string,
): TranslationSubscription {
  const changes = getInstanceChanges(instance);

  let log: LookupLog;
  /** For the moment between a new snapshot and the lookups of the next render. */
  let previousLog: LookupLog | undefined;
  let snapshot: TranslationSnapshot | undefined;
  let seenRevision = 0;
  let seenSharedRevision = 0;

  function createSnapshot(locale: string, scopeReady: boolean): TranslationSnapshot {
    const currentLog = createLookupLog(instance);
    previousLog = log;
    log = currentLog;
    seenRevision = changes.revision;
    seenSharedRevision = changes.sharedRevision;

    const track = <Args extends unknown[], Result>(
      lookup: (lookupLocale: string, key: string, ...rest: Args) => Result,
    ) => (lookupLocale: string, key: string, ...rest: Args): Result => {
      currentLog.record(lookupLocale, key);
      return attributed(() => lookup(lookupLocale, key, ...rest));
    };
    const trackedInstance: I18nInstance = {
      ...instance,
      translate: track(instance.translate),
      tryTranslate: track(instance.tryTranslate),
      hasKey: track(instance.hasKey),
    };

    return {
      locale,
      scopeReady,
      translations: createTranslations(trackedInstance, locale),
      instance: trackedInstance,
    };
  }

  function lookupsChanged(): boolean {
    if (seenRevision === changes.revision) return false;
    seenRevision = changes.revision;
    // Nothing looked up yet, so there is nothing to compare against. The
    // component may read translations in a way this module can't see.
    return log.isEmpty() || seenSharedRevision !== changes.sharedRevision || log.hasChanged();
  }

  function reportUse(report: ReportUse): void {
    const locale = instance.getLocale();
    report(locale, '');
    if (scope) report(locale, inferNamespace(scope));
    (log.isEmpty() ? previousLog ?? log : log).report(report);
  }

  return {
    subscribe(listener) {
      const stops = [
        instance.onResourcesChange(listener),
        instance.onLocaleChange(listener),
        addUser(instance, reportUse),
      ];
      return () => stops.forEach((stop) => stop());
    },

    getSnapshot() {
      const locale = instance.getLocale();
      const scopeReady = !scope || instance.isScopeLoaded(locale, scope);
      if (
        !snapshot
        || snapshot.locale !== locale
        || snapshot.scopeReady !== scopeReady
        || lookupsChanged()
      ) {
        snapshot = createSnapshot(locale, scopeReady);
      }
      return snapshot;
    },
  };
}
