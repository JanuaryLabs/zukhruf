import { test } from 'node:test';

import {
  type FixtureWorkspace,
  fixtureWorkspace,
} from '../testing/fixture-workspace.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import rule from './no-own-symbol-key.ts';

/** A typed workspace with the case file on disk, so that its tsconfig holds it, and `files`. */
async function workspace(
  files: Record<string, string> = {},
): Promise<FixtureWorkspace> {
  return fixtureWorkspace({
    'package.json': JSON.stringify({ name: '@x/pool', type: 'module' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        target: 'esnext',
        module: 'nodenext',
        lib: ['esnext'],
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
    'src/case.ts': 'export {};\n',
    ...files,
  });
}

const own = `const own = Symbol('own');`;

test('a member of an object type, an interface or a class whose key is a symbol of the file is reported', async () => {
  // Arrange
  await using fixture = await workspace();
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-own-symbol-key', rule, {
    valid: [],
    invalid: [
      `${own} export type Mark = { readonly [own]?: string };`,
      `${own} export type Marks = readonly { [own](): void }[];`,
      `${own} export interface Mark { readonly [own]: string }`,
      `${own} export interface Mark { [own](): void }`,
      `${own} export interface Mark { get [own](): string }`,
      `${own} export class Mark { readonly [own] = 1; }`,
      `${own} export class Mark { [own](): void {} }`,
      `${own} export class Mark { get [own](): number { return 1; } }`,
      `${own} export class Mark { static [own](): void {} }`,
      `${own} export class Mark { accessor [own] = 1; }`,
      `${own} export class Mark { protected readonly [own] = 1; }`,
      `${own} export class Mark { public readonly [own] = 1; }`,
      `${own} export abstract class Mark { abstract readonly [own]: number; }`,
      `${own} export abstract class Mark { abstract [own](): void; }`,
      `${own} export abstract class Mark { abstract accessor [own]: number; }`,
      `${own} export const mark: { readonly [own]: number } = { [own]: 1 };`,
      `const own = Symbol.for('@x/pool/own'); export interface Mark { readonly [own]: string }`,
      `declare const own: unique symbol; export interface Mark { readonly [own]: string }`,
      `${own} export function read(): string { type Mark = { readonly [own]: string }; const mark: Mark = { [own]: 'a' }; return mark[own]; }`,
    ].map((code) => ({
      filename,
      code,
      errors: [{ messageId: 'ownSymbolKey', data: { key: 'own' } }],
    })),
  });
});

test('a symbol that another file or another npm package declares is reported, by a named and by a namespace import, and so is a symbol that the file adds to SymbolConstructor', async () => {
  // Arrange
  await using fixture = await workspace({
    'src/keys.ts': `export const own = Symbol('own');\nexport class Holder { static readonly key: unique symbol = Symbol('key'); }\n`,
    'src/ambient.d.ts': `export declare const ambient: unique symbol;\n`,
    'node_modules/effect-types/package.json': JSON.stringify({
      name: 'effect-types',
      type: 'module',
      exports: { '.': { types: './index.d.ts' } },
    }),
    'node_modules/effect-types/index.d.ts': `export declare const TypeId: unique symbol;\n`,
  });
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-own-symbol-key', rule, {
    valid: [],
    invalid: [
      {
        filename,
        code: `import { own as mark } from './keys.ts'; export interface Mark { readonly [mark]: string }`,
        errors: [{ messageId: 'ownSymbolKey', data: { key: 'mark' } }],
      },
      {
        filename,
        code: `import * as keys from './keys.ts'; export interface Mark { readonly [keys.own]: string }`,
        errors: [{ messageId: 'ownSymbolKey', data: { key: 'keys.own' } }],
      },
      {
        filename,
        code: `import { Holder } from './keys.ts'; export interface Mark { readonly [Holder.key]: string }`,
        errors: [{ messageId: 'ownSymbolKey', data: { key: 'Holder.key' } }],
      },
      {
        filename,
        code: `import type { ambient } from './ambient.d.ts'; export interface Mark { readonly [ambient]: string }`,
        errors: [{ messageId: 'ownSymbolKey', data: { key: 'ambient' } }],
      },
      {
        filename,
        code: `import { TypeId } from 'effect-types'; export interface Mark { readonly [TypeId]: string }`,
        errors: [{ messageId: 'ownSymbolKey', data: { key: 'TypeId' } }],
      },
      {
        filename,
        code: `declare global { interface SymbolConstructor { readonly mine: unique symbol } } export interface Mark { readonly [Symbol.mine]: string }`,
        errors: [{ messageId: 'ownSymbolKey', data: { key: 'Symbol.mine' } }],
      },
    ],
  });
});

test('a well-known symbol passes, and so does a symbol that an @types package declares', async () => {
  // Arrange
  await using fixture = await workspace({
    'node_modules/@types/host/package.json': JSON.stringify({
      name: '@types/host',
      types: 'index.d.ts',
    }),
    'node_modules/@types/host/index.d.ts': `export declare const custom: unique symbol;\n`,
  });
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-own-symbol-key', rule, {
    valid: [
      `export abstract class Rows { abstract [Symbol.iterator](): Iterator<string>; }`,
      `export interface Lease { [Symbol.asyncDispose](): Promise<void> }`,
      `export class Lease { [Symbol.dispose](): void {} }`,
      `import { custom } from 'host'; export interface Shown { [custom](): string }`,
    ].map((code) => ({ filename, code })),
    invalid: [],
  });
});

test('a string key, a number key, an enum key, a private field and a named member that holds a symbol pass, and so does the symbol key of an object literal, which is a value', async () => {
  // Arrange
  await using fixture = await workspace();
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-own-symbol-key', rule, {
    valid: [
      `const name = 'name'; export interface Mark { readonly [name]: string }`,
      `const first = 0; export type Mark = { readonly [first]: string };`,
      `export class Mark { readonly ['name'] = 1; readonly #own = 1; get own(): number { return this.#own; } }`,
      `declare enum Side { Left = 'left' } export interface Mark { readonly [Side.Left]: string }`,
      `export class Mark { static readonly item: unique symbol = Symbol('item'); }`,
      `export interface Mark { readonly [key: symbol]: string }`,
      `${own} export function mark(): () => null { return Object.assign(() => null, { [own]: 1 }); }`,
    ].map((code) => ({ filename, code })),
    invalid: [],
  });
});

test('a private member passes, because it does not reach a consumer', async () => {
  // Arrange
  await using fixture = await workspace();
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-own-symbol-key', rule, {
    valid: [
      `const marker = Symbol.for('@x/pool/marker'); export class Refused extends Error { private readonly [marker] = true; static is(error: object): boolean { return marker in error; } }`,
      `${own} export class Mark { private [own](): void {} }`,
      `${own} export class Mark { private get [own](): number { return 1; } }`,
      `${own} export class Mark { private static readonly [own] = 1; }`,
      `${own} export class Mark { private accessor [own] = 1; }`,
    ].map((code) => ({ filename, code })),
    invalid: [],
  });
});

test('a symbol key that no member spells passes, although a consumer meets it: a mapped type, a Record and the inferred type of a returned object', async () => {
  // Arrange
  await using fixture = await workspace();
  const filename = fixture.path('src/case.ts');

  // Act + Assert
  typedRuleTester(fixture.root).run('no-own-symbol-key', rule, {
    valid: [
      `${own} export type Mark = { readonly [K in typeof own]: string };`,
      `${own} export type Mark = Record<typeof own, string>;`,
      `${own} export function mark() { return { [own]: 1 }; }`,
    ].map((code) => ({ filename, code })),
    invalid: [],
  });
});
