import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'zukhruf/no-of-suffix',
  configs: ['zukhruf/base'],
  message:
    /^A function name that ends in "Of" .* Then use the refactor skill to redesign them as objects/,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-of-suffix', () => {
  test('a function, a function-valued const, a class method or field, and an interface method or function property whose name ends in Of are reported (#7718)', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/names.ts', [
      `export function signalOf(value: number): number { return value; }`,
      `export const outputOf = (value: number): number => value;`,
      `export const streamOf = async function (value: number) { return value; };`,
      `export class Docker {`,
      `  networksOf(value: number): number { return value; }`,
      `  #areaOf(value: number): number { return value; }`,
      `  readonly projectOf = (value: number): number => value + this.#areaOf(value);`,
      `}`,
      `export abstract class Store { abstract keyOf(value: number): string; }`,
      `export interface Subject {`,
      `  holderOf(key: string): number;`,
      `  readonly handlerOf: (key: number) => string;`,
      `}`,
      `export default function rowOf(value: number): number { return value; }`,
      `export function aliasOf(value: number): number { return value; }`,
    ]);

    // Assert
    assert.deepEqual(lines, [1, 2, 3, 5, 6, 7, 9, 11, 12, 14, 15]);
  });

  test('a member whose name a contract fixes passes, and the contract is reported: an override, a class valueOf, an object-literal member, overloads and an ambient declaration (#7718)', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/contracts.ts', [
      `declare function rowOf(value: number): number;`,
      `export class Base { keyOf(): string { return ''; } }`,
      `export class Money extends Base {`,
      `  override keyOf(): string { return 'money'; }`,
      `  valueOf(): number { return 1; }`,
      `}`,
      `export const subject: { holderOf(key: string): number } = { holderOf: (key) => key.length };`,
      `export function cellsOf(value: string): string;`,
      `export function cellsOf(value: number): number;`,
      `export function cellsOf(value: string | number) { return value; }`,
      `export const total = rowOf(1);`,
    ]);

    // Assert
    assert.deepEqual(lines, [2, 7, 10]);
  });

  test('a value, a call, a name with Of elsewhere or Of alone, and a quantifier or preposition before Of pass (#7718)', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/values.ts', [
      `const items = [1, 2];`,
      `export const indexOf = items.indexOf(2);`,
      `export const sizeOf: number = 3;`,
      `export function ofType(value: number): number { return value; }`,
      `export function proof(value: number): number { return value; }`,
      `export function Of(value: number): number { return value; }`,
      `export function offset(value: number): number { return value; }`,
      `export class Visitor { allOf(): void {} anyOf(): void {} oneOf(): void {} }`,
      `export function asOf(position: string): string { return position; }`,
      `export const readAsOf = (position: string): string => position;`,
      `export function isOneOf(value: string): boolean { return value === ''; }`,
    ]);

    // Assert
    assert.deepEqual(lines, []);
  });
});
