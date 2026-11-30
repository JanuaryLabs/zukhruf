import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import { describe, test } from 'node:test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'zukhruf/no-reflect-get-chain',
  configs: ['zukhruf/base'],
  message:
    /^Do not walk a payload with Reflect\.get on Reflect\.get\. Type the payload from the real data/,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time, as many as this machine's processors.
describe(
  'no-reflect-get-chain',
  { concurrency: availableParallelism() },
  () => {
    test('a Reflect.get on a Reflect.get is reported: nested, through Object(), as, satisfies and !, and through a variable set from one', async () => {
      // Act
      const lines = await reportedLines(RULE, 'src/payload.ts', [
        `declare const meta: object;`,
        `export const nested: unknown = Reflect.get(Reflect.get(meta, 'Endpoints'), 'docker');`,
        `export const boxed: unknown = Reflect.get(Object(Reflect.get(meta, 'Endpoints')), 'docker');`,
        `export const cast: unknown = Reflect.get(Reflect.get(meta, 'a') as object, 'b');`,
        `export const checked: unknown = Reflect.get(Reflect.get(meta, 'a') satisfies object, 'b');`,
        `export const asserted: unknown = Reflect.get(Reflect.get(meta, 'a')!, 'b');`,
        `export function host(): unknown {`,
        `  const endpoints: unknown = Reflect.get(meta, 'Endpoints');`,
        `  const docker: unknown = Reflect.get(Object(endpoints), 'docker');`,
        `  return Reflect.get(Object(docker), 'Host');`,
        `}`,
      ]);

      // Assert
      assert.deepEqual(lines, [2, 3, 4, 5, 6, 9, 10]);
    });

    test('one Reflect.get on an object, a dynamic key or a parsed value, and a variable that a Reflect.get does not set, are not reported', async () => {
      // Act
      const lines = await reportedLines(RULE, 'src/payload.ts', [
        `declare const record: Record<string, object>;`,
        `declare const key: string;`,
        `export const one: unknown = Reflect.get(record, key);`,
        `const entry = record[key];`,
        `export const field: unknown = entry === undefined ? undefined : Reflect.get(entry, 'name');`,
        `export function read(): unknown {`,
        `  let value: object = record;`,
        `  value = Object(Reflect.get(record, key));`,
        `  return Reflect.get(value, 'name');`,
        `}`,
        `export const parsed: unknown = Reflect.get(JSON.parse('{}'), 'name');`,
      ]);

      // Assert
      assert.deepEqual(lines, []);
    });
  },
);
