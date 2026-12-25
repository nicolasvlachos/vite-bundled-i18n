import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AliasConfig } from './import-resolver';
import type { ExtractedKey } from './types';

/**
 * Cache file schema version. Bump when:
 * - the {@link CacheFileEntry} shape changes, OR
 * - we ship a fix that downstream artifacts (manifest, per-scope bundles)
 *   may have been corrupted by, so we want every existing on-disk cache
 *   discarded as part of the upgrade.
 *
 * v2 (0.7.0): forced rotation following a report of stale downstream
 * artifacts surviving incremental rebuilds. Bumping to v2 means the next
 * load discards every v1 file unconditionally — equivalent to a one-time
 * `rm -rf .i18n/cache` on upgrade, no manual step required.
 *
 * v3: entries hold import specifiers as written instead of resolved paths,
 * so a new, moved or re-aliased file is found without editing its importers.
 */
export const CACHE_SCHEMA_VERSION = 3;

/** Relative filename inside the configured cache directory. Encodes the schema version so a v3 build never accidentally loads a v2 file. */
export const CACHE_FILE_NAME = 'extraction-v3.json';

/**
 * The dev server's own cache file. A build decides from {@link CACHE_FILE_NAME}
 * whether the previous one finished, so dev must not touch that file.
 */
export const DEV_CACHE_FILE_NAME = 'extraction-v3.dev.json';

/**
 * Per-file extraction snapshot stored in the cache.
 *
 * The fields mirror the walker's per-file analysis output. On subsequent
 * runs, the walker compares `mtime` + `size` from `fs.stat` against the
 * cached entry; if both match, the entry is trusted and the AST parse is
 * skipped entirely.
 */
export interface CacheFileEntry {
  /** Modification time in milliseconds, from `fs.statSync(path).mtimeMs`. */
  mtime: number;
  /** File size in bytes — a second signal beyond mtime for filesystems with 1s mtime resolution. */
  size: number;
  /** Import specifiers as written in this file. */
  imports: string[];
  /** Specifiers of `import('./literal')` calls, as written. */
  dynamicImports: string[];
  /** Translation keys the extractor found in this file. */
  keys: ExtractedKey[];
  /** Scope strings declared via `useI18n(scope)` in this file. */
  scopes: string[];
}

/**
 * Header written alongside entries. Any mismatch on load discards the entire
 * cache — the entries can't be trusted when the context that produced them
 * has shifted (new plugin version, reshaped config, different Node).
 */
interface CacheHeader {
  schemaVersion: number;
  pluginVersion: string;
  configHash: string;
  nodeVersion: string;
  createdAt: string;
}

interface CacheFile extends CacheHeader {
  files: Record<string, CacheFileEntry>;
  aliases?: AliasConfig;
}

/**
 * Options for {@link createExtractionCache}.
 */
export interface ExtractionCacheOptions {
  /** Absolute path to the cache directory. Created on persist if missing. */
  dir: string;
  /** Plugin version (normally from `package.json`). */
  pluginVersion: string;
  /** Config hash — any change invalidates the whole cache. See {@link computeConfigHash}. */
  configHash: string;
  /**
   * Override the detected Node version. Test-only; production callers let it
   * default to `process.version`.
   */
  currentNodeVersion?: string;
  /** When true, emits cache hits/misses/invalidations to stderr. */
  debug?: boolean;
  /**
   * `'dev'` reads and writes {@link DEV_CACHE_FILE_NAME}, starting from the
   * last build's cache when that file isn't usable yet.
   */
  variant?: 'dev';
  /** Never read from or write to disk. */
  memoryOnly?: boolean;
}

/**
 * In-memory cache of per-file extraction results, backed by a JSON snapshot
 * on disk.
 *
 * Initialization loads the snapshot (if present and valid). The cache is
 * mutated in-memory via {@link set}/{@link invalidate}/{@link clear} and
 * flushed to disk via {@link persistToDisk}. All disk I/O is synchronous —
 * reads happen once at startup, writes happen once at shutdown (or debounced
 * during HMR), so `await` overhead isn't warranted.
 */
export interface ExtractionCache {
  /** Look up an entry by absolute file path. */
  get(filePath: string): CacheFileEntry | undefined;
  /** Insert or replace an entry for this file. */
  set(filePath: string, entry: CacheFileEntry): void;
  /** Remove a single entry. */
  invalidate(filePath: string): void;
  /** Drop every entry in memory. Does not touch disk until {@link persistToDisk}. */
  clear(): void;
  /** Number of cached entries. */
  size(): number;
  /** Import aliases read from tsconfig by an earlier walk. */
  getAliasConfig(): AliasConfig | undefined;
  /** Remember the import aliases together with the files they came from. */
  setAliasConfig(config: AliasConfig): void;
  /**
   * Persist the in-memory entries to disk as a single atomic write
   * (`writeFileSync` to a temp path, then `rename`). Creates the cache
   * directory if it doesn't exist yet.
   */
  persistToDisk(): void;
  /** Whether anything changed since the cache was loaded or last persisted. */
  hasChanges(): boolean;
}

/**
 * Create a cache instance, eagerly loading from disk if a valid snapshot
 * exists at `{dir}/{CACHE_FILE_NAME}`. A missing, unreadable, or
 * header-mismatched snapshot yields an empty cache — the caller's next walk
 * populates it fresh.
 */
export function createExtractionCache(options: ExtractionCacheOptions): ExtractionCache {
  const nodeVersion = options.currentNodeVersion ?? process.version;
  const filePath = path.join(
    options.dir,
    options.variant === 'dev' ? DEV_CACHE_FILE_NAME : CACHE_FILE_NAME,
  );
  const load = (file: string): CacheSnapshot => options.memoryOnly
    ? { entries: new Map() }
    : loadSnapshotOrEmpty(file, {
      pluginVersion: options.pluginVersion,
      configHash: options.configHash,
      nodeVersion,
      debug: options.debug,
    });

  let snapshot = load(filePath);
  let changed = false;
  if (options.variant === 'dev' && snapshot.entries.size === 0) {
    snapshot = load(path.join(options.dir, CACHE_FILE_NAME));
    changed = snapshot.entries.size > 0;
  }
  const { entries } = snapshot;
  let { aliases } = snapshot;

  /**
   * Structured-format debug logger. Every line carries the PID and an
   * ISO-8601 timestamp so a future investigation can correlate cache
   * activity across processes (e.g. `vite dev` running while
   * `npm run build` fires) without guessing.
   *
   * Enabled by `VITE_I18N_CACHE_DEBUG=1` (resolved upstream into
   * `options.debug`). Off by default — production builds are silent.
   */
  function debugLog(action: string, detail: Record<string, unknown> = {}): void {
    if (!options.debug) return;
    const stamp = new Date().toISOString();
    const fields = Object.entries(detail)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
    console.warn(`[i18n-cache pid=${process.pid} ${stamp}] ${action}${fields ? ' ' + fields : ''}`);
  }

  debugLog('init', {
    file: filePath,
    loadedEntries: entries.size,
    pluginVersion: options.pluginVersion,
    configHash: options.configHash.slice(0, 12),
  });

  return {
    get(filePath) {
      return entries.get(filePath);
    },

    set(filePath, entry) {
      entries.set(filePath, entry);
      changed = true;
    },

    invalidate(filePath) {
      if (entries.delete(filePath)) changed = true;
      debugLog('invalidate', { file: filePath });
    },

    clear() {
      const before = entries.size;
      entries.clear();
      aliases = undefined;
      changed = true;
      debugLog('clear', { droppedEntries: before });
    },

    size() {
      return entries.size;
    },

    getAliasConfig() {
      return aliases;
    },

    setAliasConfig(config) {
      aliases = config;
      changed = true;
    },

    hasChanges() {
      return changed;
    },

    persistToDisk() {
      if (options.memoryOnly) return;
      const payload: CacheFile = {
        schemaVersion: CACHE_SCHEMA_VERSION,
        pluginVersion: options.pluginVersion,
        configHash: options.configHash,
        nodeVersion,
        createdAt: new Date().toISOString(),
        files: Object.fromEntries(entries),
        aliases,
      };

      try {
        fs.mkdirSync(options.dir, { recursive: true });
      } catch (error) {
        debugLog('persist-failed', { stage: 'mkdir', dir: options.dir, error: (error as Error).message });
        return;
      }

      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.writeFileSync(tmpPath, JSON.stringify(payload));
        fs.renameSync(tmpPath, filePath);
        changed = false;
        // Re-stat after the rename so the logged mtime matches what
        // the next build's `detectStaleness` will see. Useful when a
        // racing process touches the file between rename and stat.
        let mtimeMs: number | null = null;
        try { mtimeMs = fs.statSync(filePath).mtimeMs; } catch { /* swallow */ }
        debugLog('persist', { file: filePath, entries: entries.size, mtimeMs });
      } catch (error) {
        debugLog('persist-failed', { stage: 'write', error: (error as Error).message });
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* swallow */ }
      }
    },
  };
}

/** What a cache file holds once its header has been checked. */
interface CacheSnapshot {
  entries: Map<string, CacheFileEntry>;
  aliases?: AliasConfig;
}

/**
 * Attempt to load + validate a cache file. Returns an empty snapshot on any of:
 * - missing file
 * - corrupt JSON
 * - schema/plugin/config/node-major mismatch
 */
function loadSnapshotOrEmpty(
  filePath: string,
  context: { pluginVersion: string; configHash: string; nodeVersion: string; debug?: boolean },
): CacheSnapshot {
  const empty: CacheSnapshot = { entries: new Map() };

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return empty;
  }

  let parsed: Partial<CacheFile> | null = null;
  try {
    parsed = JSON.parse(raw) as Partial<CacheFile>;
  } catch {
    if (context.debug) {
      console.warn(`[i18n-cache pid=${process.pid} ${new Date().toISOString()}] load-rejected reason=corrupt-json file=${filePath}`);
    }
    return empty;
  }

  function reject(reason: string): CacheSnapshot {
    if (context.debug) {
      console.warn(`[i18n-cache pid=${process.pid} ${new Date().toISOString()}] load-rejected reason=${reason} file=${filePath}`);
    }
    return empty;
  }

  if (!parsed || typeof parsed !== 'object') return reject('not-object');
  if (parsed.schemaVersion !== CACHE_SCHEMA_VERSION) return reject(`schema-version-mismatch (got=${String(parsed.schemaVersion)} want=${CACHE_SCHEMA_VERSION})`);
  if (parsed.pluginVersion !== context.pluginVersion) return reject(`plugin-version-mismatch (got=${String(parsed.pluginVersion)} want=${context.pluginVersion})`);
  if (parsed.configHash !== context.configHash) return reject('config-hash-mismatch');

  if (!isCompatibleNodeVersion(parsed.nodeVersion, context.nodeVersion)) return reject(`node-version-mismatch (got=${String(parsed.nodeVersion)} want=${context.nodeVersion})`);

  if (!parsed.files || typeof parsed.files !== 'object') return reject('no-files');

  const entries = new Map<string, CacheFileEntry>();
  for (const [key, value] of Object.entries(parsed.files)) {
    if (value && typeof value === 'object') {
      entries.set(key, value as CacheFileEntry);
    }
  }
  return { entries, aliases: parsed.aliases };
}

/**
 * Two Node versions are compatible iff their major components match. Minor
 * and patch differences are ignored — AST parser behavior is stable within a
 * major.
 */
function isCompatibleNodeVersion(
  cached: string | undefined,
  current: string,
): boolean {
  if (!cached) return false;
  return majorOf(cached) === majorOf(current);
}

function majorOf(version: string): string {
  const trimmed = version.startsWith('v') ? version.slice(1) : version;
  const dot = trimmed.indexOf('.');
  return dot === -1 ? trimmed : trimmed.slice(0, dot);
}

/**
 * Hash the extraction-relevant slice of config into a stable sha256. Any
 * change to a field that affects the walker's output bumps the hash,
 * invalidating the whole cache.
 *
 * Input is JSON-serialized with sorted keys so object-key ordering doesn't
 * perturb the result.
 */
export function computeConfigHash(input: unknown): string {
  const stable = stableStringify(input);
  return crypto.createHash('sha256').update(stable).digest('hex');
}

/**
 * JSON.stringify with deterministic object-key ordering. Arrays keep their
 * order (they're semantically meaningful — page globs have priority).
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const body = keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
    .join(',');
  return `{${body}}`;
}
