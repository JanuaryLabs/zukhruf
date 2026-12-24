import { type Tree, writeJson } from '@nx/devkit';

import type { App } from '../node-app.ts';

/**
 * The type-check-only tsconfig of sdk-it.config.ts and openapi.ts: they are
 * outside src, so this tsconfig is what type-checks them, and the project's
 * tsconfig.json references it (ADR 0022).
 */
export function scriptsTsconfig(rootOffset: string) {
  return {
    extends: `${rootOffset}tsconfig.base.json`,
    compilerOptions: {
      outDir: 'out-tsc/scripts',
      rootDir: '.',
      tsBuildInfoFile: 'out-tsc/tsconfig.scripts.tsbuildinfo',
      types: ['node'],
    },
    include: ['openapi.ts', 'sdk-it.config.ts'],
  };
}

/**
 * @nx/node writes the app tsconfigs with `module: nodenext` and dist as the
 * outDir. The app keeps the workspace base (bundler resolution) and keeps dist
 * free of type-check output: typecheck writes to out-tsc.
 */
export function writeTsconfigs(
  tree: Tree,
  { projectRoot, rootOffset }: App,
): void {
  const base = `${rootOffset}tsconfig.base.json`;
  writeJson(tree, `${projectRoot}/tsconfig.json`, {
    extends: base,
    files: [],
    include: [],
    references: [
      { path: './tsconfig.app.json' },
      { path: './tsconfig.test.json' },
      { path: './tsconfig.scripts.json' },
    ],
  });
  writeJson(tree, `${projectRoot}/tsconfig.app.json`, {
    extends: base,
    compilerOptions: {
      outDir: 'out-tsc',
      rootDir: 'src',
      tsBuildInfoFile: 'out-tsc/tsconfig.app.tsbuildinfo',
      types: ['node'],
    },
    include: ['src/**/*.ts'],
    exclude: ['src/**/*.test.ts', 'src/testing/**'],
  });
  writeJson(tree, `${projectRoot}/tsconfig.test.json`, {
    extends: base,
    compilerOptions: {
      outDir: 'out-tsc',
      rootDir: 'src',
      tsBuildInfoFile: 'out-tsc/tsconfig.test.tsbuildinfo',
      types: ['node'],
    },
    include: ['src/**/*.test.ts', 'src/testing/**/*.ts'],
    references: [{ path: './tsconfig.app.json' }],
  });
  writeJson(
    tree,
    `${projectRoot}/tsconfig.scripts.json`,
    scriptsTsconfig(rootOffset),
  );
}
