import { dirname, extname, join, resolve } from 'node:path';

import { isRecord } from '../unknown-values.ts';
import { readJson } from './project-manifest.ts';

function isModulePackage(directory: string): boolean {
  const manifest = readJson(join(directory, 'package.json'));
  if (isRecord(manifest)) return manifest['type'] === 'module';
  const parent = dirname(directory);
  return parent !== directory && isModulePackage(parent);
}

/**
 * Whether `filename` is an ES module, as its name and its package say: `.mjs`
 * and `.mts` are, `.cjs` and `.cts` are not, and any other file is one when the
 * nearest package.json has `"type": "module"`. The parser cannot say it: it
 * reads each TypeScript file as a module.
 */
export function isEsModule(filename: string): boolean {
  const extension = extname(filename);
  if (extension === '.mjs' || extension === '.mts') return true;
  if (extension === '.cjs' || extension === '.cts') return false;
  return isModulePackage(dirname(resolve(filename)));
}
