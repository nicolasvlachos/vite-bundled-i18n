import fs from 'node:fs';
import type { I18nSharedConfig } from '../core/config';
import { resolveCacheConfig, type CacheOptionInput } from '../extractor/cache-config';
import { applyDynamicKeys } from '../extractor/dynamic-keys';
import {
  computeConfigHash,
  createExtractionCache,
  type CacheFileEntry,
} from '../extractor/extraction-cache';
import type { ImportAlias } from '../extractor/import-resolver';
import { extractFile, walkAll } from '../extractor/walker';
import type { ProjectAnalysis, WalkerOptions } from '../extractor/walker-types';
import { PLUGIN_VERSION } from './version';

/** Quiet time after an edit before the extraction cache is written again. */
const PERSIST_DELAY_MS = 500;

export interface DevAnalysisOptions {
  rootDir: string;
  localesDir: string;
  defaultLocale: string;
  /** Page globs. Without them there is nothing to analyze. */
  pages: string[] | undefined;
  extractionScope: 'global' | 'scoped';
  sharedConfig: I18nSharedConfig;
  /** `resolve.alias` of the Vite config. */
  aliases: readonly ImportAlias[];
  cache: CacheOptionInput;
}

/**
 * The project's extraction state during `vite dev`: one walk shared by
 * everything the dev server answers with, kept current as files are edited.
 */
export interface DevAnalysis {
  /** What the walker found, or undefined when no pages are configured. */
  walked(): ProjectAnalysis | undefined;
  /**
   * {@link walked} plus the keys declared in `bundling.dynamicKeys`, like the
   * production build uses. Undefined when the project can't be walked.
   */
  current(): ProjectAnalysis | undefined;
  /** Changes whenever {@link current} would ship other keys or scopes. */
  signature(): string;
  /** Forget the walk; the next call to {@link walked} repeats it. */
  invalidate(): void;
  /**
   * Take note of a source file Vite just processed. Returns true, and
   * invalidates the walk, when the edit can affect what pages use.
   */
  noteSourceFile(filePath: string): boolean;
  /** Write the extraction cache to disk if anything changed. */
  persist(): void;
  /** {@link persist}, once edits have paused. */
  persistSoon(): void;
  /** Write what's left and release timers and process listeners. */
  dispose(): void;
}

/** The parts of an extraction that decide what a page uses. */
function extractionSignature(entry: CacheFileEntry): string {
  return JSON.stringify([
    entry.keys.map((key) => [key.key, key.staticParts, key.optional]),
    entry.scopes,
    entry.imports,
    entry.dynamicImports,
  ]);
}

export function createDevAnalysis(options: DevAnalysisOptions): DevAnalysis {
  const { rootDir, sharedConfig, extractionScope, defaultLocale } = options;
  const pages = options.pages ?? [];
  const cacheSettings = resolveCacheConfig(options.cache, { rootDir });
  const persistent = cacheSettings.enabled && cacheSettings.persist;

  if (cacheSettings.enabled && cacheSettings.clearBeforeStart) {
    try {
      fs.rmSync(cacheSettings.dir, { recursive: true, force: true });
    } catch {
      // Non-fatal — fall through to a fresh cache.
    }
  }

  // With caching turned off the entries still live in memory: they tell
  // whether an edit changed anything, and save parsing every file per edit.
  const cache = createExtractionCache({
    dir: cacheSettings.dir,
    variant: 'dev',
    memoryOnly: !cacheSettings.enabled,
    pluginVersion: PLUGIN_VERSION,
    configHash: computeConfigHash({
      pages: options.pages,
      defaultLocale,
      extractionScope,
      hookSources: sharedConfig.extraction?.hookSources,
      keyFields: sharedConfig.extraction?.keyFields,
      dictionaries: sharedConfig.dictionaries,
      crossNamespacePacking: sharedConfig.bundling?.crossNamespacePacking,
    }),
    debug: cacheSettings.debug,
  });

  const walkerOptions: WalkerOptions & { rootDir: string; extractionScope: 'global' | 'scoped' } = {
    pages,
    rootDir,
    localesDir: options.localesDir,
    defaultLocale,
    extractionScope,
    hookSources: sharedConfig.extraction?.hookSources,
    keyFields: sharedConfig.extraction?.keyFields,
    aliases: options.aliases,
    cache,
  };

  let walkedAnalysis: ProjectAnalysis | undefined;
  let currentAnalysis: ProjectAnalysis | undefined;
  /** When the last walk started. Undefined before the first one. */
  let walkedAt: number | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;

  function walked(): ProjectAnalysis | undefined {
    if (pages.length === 0) return undefined;
    if (!walkedAnalysis) {
      walkedAt = Date.now();
      walkedAnalysis = walkAll(walkerOptions);
    }
    return walkedAnalysis;
  }

  function withDeclaredKeys(analysis: ProjectAnalysis): ProjectAnalysis {
    const dynamicKeys = sharedConfig.bundling?.dynamicKeys;
    if (!dynamicKeys || dynamicKeys.length === 0) return analysis;

    // `applyDynamicKeys` adds to the routes in place; diagnostics still need
    // the walk as it was.
    const copy: ProjectAnalysis = {
      ...analysis,
      routes: analysis.routes.map((route) => ({ ...route, keys: [...route.keys] })),
    };
    applyDynamicKeys(copy, {
      dynamicKeys,
      dictionaries: sharedConfig.dictionaries,
      crossNamespacePacking: sharedConfig.bundling?.crossNamespacePacking,
    });
    return copy;
  }

  function current(): ProjectAnalysis | undefined {
    if (!currentAnalysis) {
      try {
        const analysis = walked();
        currentAnalysis = analysis && withDeclaredKeys(analysis);
      } catch {
        return undefined;
      }
    }
    return currentAnalysis;
  }

  function invalidate(): void {
    walkedAnalysis = undefined;
    currentAnalysis = undefined;
  }

  function persist(): void {
    clearTimeout(persistTimer);
    persistTimer = undefined;
    if (persistent && cache.hasChanges()) cache.persistToDisk();
  }

  // Covers whatever an exit cuts short before `persistSoon` gets to it.
  process.once('beforeExit', persist);
  process.once('exit', persist);

  return {
    walked,
    current,
    invalidate,
    persist,

    signature() {
      return JSON.stringify(current()?.routes.map((route) => [
        route.entryPoint,
        route.scopes,
        route.keys.map((key) => key.staticParts ?? key.key),
      ]));
    },

    noteSourceFile(filePath) {
      if (walkedAt === undefined) return false;

      const known = cache.get(filePath);
      if (!known) {
        // No page reached this file in the last walk. That only changes when
        // a file that imports it does, or when it didn't exist back then.
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        if (!stat || stat.ctimeMs < walkedAt) return false;
        invalidate();
        return true;
      }

      // Read the file itself: the code Vite hands to plugins has been
      // compiled, which removes `as const` and with it keys.
      const now = extractFile(filePath, walkerOptions);
      if (!now || now === known) return false;
      if (extractionSignature(now) === extractionSignature(known)) return false;
      invalidate();
      return true;
    },

    persistSoon() {
      clearTimeout(persistTimer);
      persistTimer = setTimeout(persist, PERSIST_DELAY_MS);
      persistTimer.unref?.();
    },

    dispose() {
      persist();
      process.off('beforeExit', persist);
      process.off('exit', persist);
    },
  };
}
