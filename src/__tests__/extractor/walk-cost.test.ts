import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExtractionCache } from '../../extractor/extraction-cache';
import * as extractModule from '../../extractor/extract';
import { walkAll } from '../../extractor/walker';

/**
 * Pages share most of their components. One walk looks at each file once,
 * however many pages reach it.
 */

const PAGES = 8;
const COMPONENTS = 5;
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-walk-cost-'));
  for (let c = 0; c < COMPONENTS; c++) {
    write(`src/components/C${c}.tsx`, `import { t } from 'vite-bundled-i18n'; export const c = () => t('shared.c${c}');`);
  }
  const imports = Array.from({ length: COMPONENTS }, (_, c) => `import '../components/C${c}';`).join('\n');
  for (let p = 0; p < PAGES; p++) {
    write(`src/pages/P${p}.tsx`, `${imports}\nimport { t } from 'vite-bundled-i18n'; t('page.p${p}');`);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function walk(cache?: ReturnType<typeof createExtractionCache>) {
  return walkAll({ pages: ['src/pages/*.tsx'], rootDir: root, localesDir: 'locales', defaultLocale: 'en', cache });
}

describe('cost of one walk', () => {
  it('parses a shared component once without a cache', () => {
    const parse = vi.spyOn(extractModule, 'extractKeys');
    const analysis = walk();
    expect(analysis.routes).toHaveLength(PAGES);
    expect(analysis.routes.every((route) => route.keys.length === COMPONENTS + 1)).toBe(true);
    expect(parse).toHaveBeenCalledTimes(PAGES + COMPONENTS);
  });

  it('checks each source file on disk once with a warm cache', () => {
    const cache = createExtractionCache({ dir: path.join(root, 'cache'), pluginVersion: '1', configHash: 'x' });
    walk(cache);
    const stat = vi.spyOn(fs, 'statSync');
    const exists = vi.spyOn(fs, 'existsSync');
    walk(cache);
    const looked = [...stat.mock.calls, ...exists.mock.calls]
      .map(([file]) => String(file))
      .filter((file) => file.includes(`${path.sep}src${path.sep}`));
    expect(looked).toHaveLength(PAGES + COMPONENTS);
  });
});
