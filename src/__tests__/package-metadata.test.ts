import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('package metadata', () => {
  it('ships TypeScript as a runtime dependency for the plugin entrypoint', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8'),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(pkg.dependencies?.typescript).toBeDefined();
    expect(pkg.devDependencies?.typescript).toBeUndefined();
  });

  it('publishes generated fallback types that match the runtime shim exports', () => {
    const postbuild = fs.readFileSync(
      path.join(process.cwd(), 'scripts/postbuild-lib.mjs'),
      'utf-8',
    );

    expect(postbuild).toContain('export type I18nPageIdentifier = string;');
    expect(postbuild).toContain(
      'export const PAGE_SCOPE_MAP: Readonly<Record<string, readonly string[]>>;',
    );
  });

  it('publishes the consumer Codex skill and package docs', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8'),
    ) as {
      files?: string[];
    };

    expect(pkg.files).toContain('skills/**');
    expect(pkg.files).toContain('docs/api.md');
    expect(pkg.files).toContain('docs/architecture.md');
    expect(pkg.files).toContain('docs/getting-started.md');
    expect(pkg.files).not.toContain('docs/**/*.md');
    expect(fs.existsSync(path.join(process.cwd(), 'skills/vite-bundled-i18n/SKILL.md'))).toBe(true);
  });
});
