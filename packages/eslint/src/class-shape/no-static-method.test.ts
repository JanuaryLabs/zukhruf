import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const asyncStatic: RuleUnderTest = {
  id: 'zukhruf/no-static-method',
  configs: ['zukhruf/base'],
  lib: ['esnext'],
  message:
    /^Do not make an async static method\. Hang the act on the object that owns the resource \(an instance method of that owner, or a constructor that does the work\)\. This rule is a warning now, and it becomes an error soon\.$/,
};

const formatByName: RuleUnderTest = {
  ...asyncStatic,
  message:
    /^Do not select a format with the name of a static method, .*\(a Strategy\) that has the instance methods parse and stringify.* This rule is a warning now, and it becomes an error soon\.$/,
};

const staticHelper: RuleUnderTest = {
  ...asyncStatic,
  message:
    /^Do not keep a helper on a class as a static method\. Move it to the object that owns the data, as an instance method, or make it a module function\..* This rule is a warning now, and it becomes an error soon\.$/,
};

const notOwnValue: RuleUnderTest = {
  ...asyncStatic,
  message:
    /^A static from or parse is a conversion, and a conversion gives its own class\. This one gives a different type\..* This rule is a warning now, and it becomes an error soon\.$/,
};

// Each test lints a workspace of its own in processes of its own, so the
// tests run at the same time. Each test asserts every message of the rule in
// its file against one kind, so a line reported with another kind fails it.
describe('no-static-method', () => {
  test('an async static method, an async generator, and a static method or function field whose return type is a Promise or a PromiseLike are reported as async, before any other kind (#6278)', async () => {
    // Act
    const lines = await reportedLines(asyncStatic, 'src/stores.ts', [
      `export class Store {`,
      `  static async open(options: string): Promise<Store> { return new Store(); }`,
      `  static async *stream(): AsyncGenerator<number> { yield 1; }`,
      `  static start(): Promise<Store> { return Promise.resolve(new Store()); }`,
      `  static connect() { return Promise.resolve(new Store()); }`,
      `  static later(): PromiseLike<Store> { return Promise.resolve(new Store()); }`,
      `  static async from(text: string): Promise<Store> { return new Store(); }`,
      `  static async fromTrec(text: string) { return new Store(); }`,
      `  static async parse(text: string) { return new Store(); }`,
      `  static readonly opener = async (): Promise<Store> => new Store();`,
      `  static readonly waiter = function (): Promise<Store> { return Promise.resolve(new Store()); };`,
      `}`,
      `export class TestCollection { static async read(directory: string, layout: string): Promise<TestCollection> { return new TestCollection(); } }`,
      `export class PostgresStore { static async open(options: string): Promise<PostgresStore> { return new PostgresStore(); } }`,
      `export class Mixed { static maybe(wait: boolean): Mixed | Promise<Mixed> { return wait ? Promise.resolve(new Mixed()) : new Mixed(); } }`,
    ]);

    // Assert
    assert.deepEqual(lines, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15]);
  });

  test('a sync static method or function field named from or parse and then a new word picks a format by its name, also when it returns its own class (#6278)', async () => {
    // Act
    const lines = await reportedLines(formatByName, 'src/qrels.ts', [
      `export class Qrels {`,
      `  static fromTrec(text: string): Qrels { return new Qrels(); }`,
      `  static fromBeir(tsv: string): Qrels { return new Qrels(); }`,
      `  static parseJson(text: string): string { return text; }`,
      `  static from_csv(text: string): Qrels { return new Qrels(); }`,
      `  static from2(text: string): Qrels { return new Qrels(); }`,
      `  static readonly fromJson = (text: string): Qrels => new Qrels();`,
      `}`,
    ]);

    // Assert
    assert.deepEqual(lines, [2, 3, 4, 5, 6, 7]);
  });

  test('a sync static method of any modifier, name or kind other than a from or parse method is reported as a helper, in a declaration, an abstract class and a class expression (#6278)', async () => {
    // Act
    const lines = await reportedLines(staticHelper, 'src/helpers.ts', [
      `export class RatioOfSums {`,
      `  static of(ratios: number[]): RatioOfSums { return new RatioOfSums(); }`,
      `  public static create(): RatioOfSums { return new RatioOfSums(); }`,
      `  protected static open(path: string): RatioOfSums { return new RatioOfSums(); }`,
      `  private static segment(text: string): string[] { return [text]; }`,
      `  static #render(): string { return ''; }`,
      `  static start(): void {}`,
      `  static get from(): RatioOfSums { return new RatioOfSums(); }`,
      `  static set parse(value: string) {}`,
      `  static *counts(): Generator<number> { yield RatioOfSums.#render().length; }`,
      `  static *items(): Generator<number> { yield 1; }`,
      `  static ['render'](): string { return ''; }`,
      `  static fromage(): RatioOfSums { return new RatioOfSums(); }`,
      `  static parser(): RatioOfSums { return new RatioOfSums(); }`,
      `}`,
      `export abstract class Shape { static unit(): number { return 1; } }`,
      `export const Box = class { static wrap(value: number): number { return value; } };`,
      `class Hidden { static readonly helper = (value: number): number => value; }`,
      `export class Field { static readonly format = function (value: number): string { return String(value); }; }`,
      `const key = 'computed';`,
      `export class Keyed { static [key](): number { return new Hidden() ? 1 : 0; } }`,
    ]);

    // Assert
    assert.deepEqual(
      lines,
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 18, 19, 21],
    );
  });

  test('a sync static from or parse that does not return its own class, or its own class or null or undefined, is reported as not its own value, and one that returns its own class or null passes as URL.parse does (#6278)', async () => {
    // Act
    const lines = await reportedLines(notOwnValue, 'src/conversions.ts', [
      `export class Other {}`,
      `export class ToOther { static from(value: string): Other { return new Other(); } }`,
      `export class ToText { static parse(text: string): string { return text; } }`,
      `export class ToVoid { static from(text: string): void {} }`,
      `export class ToNull { static parse(text: string): ToNull | null { return text ? new ToNull() : null; } }`,
      `export class Base { static from(text: string): Sub { return new Sub(); } }`,
      `export class Sub extends Base {}`,
      `export class ToAny { static parse(text: string) { return JSON.parse(text); } }`,
      `export class ToItems { static *from(): Generator<ToItems> { yield new ToItems(); } }`,
      `export class ToStatic { static from(): typeof ToStatic { return ToStatic; } }`,
      `export class ToField { static readonly parse = (text: string): string => text; }`,
      `export class ToNothing { static parse(text: string): undefined { return undefined; } }`,
    ]);

    // Assert
    assert.deepEqual(lines, [2, 3, 4, 6, 8, 9, 10, 11, 12]);
  });

  test('a sync from or parse that returns its own class, with type arguments, or or undefined, a constant, a static block, a well-known symbol key, an overload signature, a declare member and an instance method pass (#6278)', async () => {
    // Act
    const lines = await reportedLines(staticHelper, 'src/allowed.ts', [
      `export class JsonValue {`,
      `  static parse(text: string): JsonValue { return JsonValue.from(JSON.parse(text)); }`,
      `  static from(value: unknown): JsonValue { return value ? new JsonValue() : new JsonValue(); }`,
      `}`,
      `export class Caller { static parse(serialized: string): Caller { return new Caller(serialized); } constructor(readonly name: string) {} }`,
      `export class Box<T> { static from<T>(value: T): Box<T> { return new Box(value); } constructor(readonly value: T) {} }`,
      `export class Url { static parse(text: string): Url | undefined { return text ? new Url() : undefined; } }`,
      `export class Inferred { static from(text: string) { return new Inferred(text); } constructor(readonly text: string) {} }`,
      `export class Arrow { static readonly from = (): Arrow => new Arrow(); }`,
      `export class Quoted { static ['parse'](text: string): Quoted { return new Quoted(); } }`,
      `export class Constants {`,
      `  static readonly answer = 'null';`,
      `  static readonly defaults = { size: 1 };`,
      `  static readonly tag = Symbol('tag');`,
      `  static count = 0;`,
      `  static { Constants.count = 1; }`,
      `  static [Symbol.hasInstance](value: unknown): boolean { return value === Constants.tag; }`,
      `  declare static helper: () => void;`,
      `  of(): number { return Constants.count; }`,
      `  async open(): Promise<number> { return 1; }`,
      `}`,
    ]);

    // Assert
    assert.deepEqual(lines, []);
  });

  test('overload signatures are not reported, and the implementation is reported once (#6278)', async () => {
    // Act
    const lines = await reportedLines(staticHelper, 'src/overloads.ts', [
      `export class Overloaded {`,
      `  static of(value: string): string;`,
      `  static of(value: number): number;`,
      `  static of(value: string | number): string | number { return value; }`,
      `}`,
    ]);

    // Assert
    assert.deepEqual(lines, [4]);
  });

  test('a declaration file is not checked (#6278)', async () => {
    // Act
    const lines = await reportedLines(staticHelper, 'src/ambient.d.ts', [
      `export declare class Store {`,
      `  static open(): Promise<Store>;`,
      `  static of(): Store;`,
      `  static fromTrec(text: string): Store;`,
      `  static readonly from: () => string;`,
      `}`,
    ]);

    // Assert
    assert.deepEqual(lines, []);
  });
});
