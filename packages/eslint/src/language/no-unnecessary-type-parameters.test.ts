import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const COMMUNITY = '@typescript-eslint/no-unnecessary-type-parameters';

const rule: RuleUnderTest = {
  id: 'zukhruf/no-unnecessary-type-parameters',
  configs: ['zukhruf/base'],
  lib: ['esnext'],
  message:
    /^Type parameter T is (?:never used|used only once) in the function signature\.$/,
};

describe('no-unnecessary-type-parameters', () => {
  test('a type parameter that a function signature uses once is reported, in each form that a function has', async () => {
    // Act
    const lines = await reportedLines(rule, 'src/functions.ts', [
      `export function parseBody<T>(text: string): T { return JSON.parse(text); }`,
      `export const log = <T,>(value: T): void => { void value; };`,
      `export const send = function <T>(value: T): void { void value; };`,
      `export interface Reader { read<T>(): T; }`,
      `export type Read = <T>() => T;`,
      `export declare function load<T>(): T;`,
      `export function same<T>(value: T): T { return value; }`,
    ]);

    // Assert
    assert.deepEqual(lines, [1, 2, 3, 4, 5, 6]);
  });

  test('a needless type parameter that a method has of its own is reported, in a class whose own type parameter passes', async () => {
    // Act
    const lines = await reportedLines(rule, 'src/source.ts', [
      `export abstract class Source<Row> {`,
      `  abstract accept(row: Row): void;`,
      `  abstract load<T>(): T;`,
      `  read<T>(): T { return JSON.parse('1'); }`,
      `}`,
    ]);

    // Assert
    assert.deepEqual(lines, [3, 4]);
  });

  test('the type parameter of an abstract class that its subclass gives, and one of a class expression, pass, and the rule of typescript-eslint reports both: when it stops, turn it on in base and delete the rule of zukhruf', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      'nx.json': '{}',
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, types: [] },
        include: ['**/*.ts'],
      }),
      'eslint.config.mjs': fixtureConfig(
        `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
         { files: ['**/*.ts'], rules: { '${COMMUNITY}': 'error' } }`,
      ),
      'src/step.ts': [
        `export abstract class Step<Subject> { abstract run(subject: Subject): void; }`,
        `export class Lint extends Step<string> { run(subject: string): void { void subject; } }`,
        `export const Box = class<Value> { accept(value: Value): void { void value; } };`,
        ``,
      ].join('\n'),
    });

    // Act
    const findings = await lint(workspace.root, ['src']);

    // Assert
    assert.deepEqual(
      findings
        .filter(({ ruleId }) => ruleId === COMMUNITY || ruleId === rule.id)
        .map(({ ruleId, line }) => ({ ruleId, line })),
      [
        { ruleId: COMMUNITY, line: 1 },
        { ruleId: COMMUNITY, line: 3 },
      ],
    );
  });
});
