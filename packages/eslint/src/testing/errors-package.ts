import { posix } from 'node:path';

import {
  type FixtureWorkspace,
  fixtureWorkspace,
} from './fixture-workspace.ts';

/**
 * Files of a fixture workspace that install @zukhruf/errors as a consumer gets
 * it: a package.json with its name and the `.d.ts` of `ErrorScope`, as the
 * package's README declares the API.
 */
const errorsPackage: Readonly<Record<string, string>> = {
  'node_modules/@zukhruf/errors/package.json': JSON.stringify({
    name: '@zukhruf/errors',
    type: 'module',
    exports: { '.': { types: './index.d.ts' } },
  }),
  'node_modules/@zukhruf/errors/index.d.ts': [
    'type AnyErrorClass = abstract new (...args: never[]) => Error;',
    'export declare class ErrorScope<const P extends `@${string}/${string}`> {',
    '  constructor(pkg: P);',
    '  brand(errorClass: AnyErrorClass, name: string): void;',
    '  brandOperational(errorClass: AnyErrorClass, name: string): void;',
    '  brandFamily(familyClass: AnyErrorClass, name: string): void;',
    '}',
    '',
  ].join('\n'),
};

/** The tsconfig of a typed fixture that imports @zukhruf/errors by its exports. */
const errorsTsconfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    target: 'esnext',
    module: 'nodenext',
    lib: ['esnext'],
    types: [],
  },
  include: ['**/*.ts'],
});

/**
 * A typed fixture workspace for a rule about @zukhruf/errors: it installs
 * {@link errorsPackage}, has {@link errorsTsconfig} at its root and the
 * package `@x/pool` at `packageRoot` (`.` for the root), plus `files`
 * (workspace-relative path → content). A typed rule tester lints only a file
 * the tsconfig holds, so a test puts its case file on disk through `files`.
 */
export async function errorsWorkspace(
  packageRoot: string,
  files: Record<string, string>,
): Promise<FixtureWorkspace> {
  return fixtureWorkspace({
    ...errorsPackage,
    'tsconfig.json': errorsTsconfig,
    [posix.join(packageRoot, 'package.json')]: JSON.stringify({
      name: '@x/pool',
      type: 'module',
    }),
    ...files,
  });
}
