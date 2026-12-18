/**
 * Files of a fixture workspace that install @zukhruf/errors as a consumer gets
 * it: a package.json with its name and the `.d.ts` of `ErrorScope`, as the
 * package's README declares the API.
 */
export const errorsPackage: Readonly<Record<string, string>> = {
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
    '  brandFamily(familyClass: AnyErrorClass, name: string): void;',
    '}',
    '',
  ].join('\n'),
};

/** The tsconfig of a typed fixture that imports @zukhruf/errors by its exports. */
export const errorsTsconfig = JSON.stringify({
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
