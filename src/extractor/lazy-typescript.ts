import { createRequire } from 'node:module';
import type ts from 'typescript';

let instance: typeof ts | undefined;

/**
 * The TypeScript compiler, loaded on first use.
 *
 * Loading it takes a few hundred milliseconds, and `vite.config.ts` imports
 * the plugin on every start. With a warm extraction cache no file needs
 * parsing, so a static import would make every start pay for nothing.
 */
export function loadTypeScript(): typeof ts {
  instance ??= createRequire(import.meta.url)('typescript') as typeof ts;
  return instance;
}
