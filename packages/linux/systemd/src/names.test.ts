import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { test } from '@zukhruf/parameterized-test';

import {
  type AbsolutePath,
  instanceName,
  isAbsolutePath,
  namedPathUnitName,
  pathUnitName,
} from './names.ts';
import {
  DEBIAN,
  type Machine,
  ROOT,
  runProgram,
  startMachine,
} from './testing/machine.ts';

void test('the unit name of a long path is cut to 255 characters and ends in the hash of systemd', () => {
  assert.equal(
    pathUnitName(`/${'d'.repeat(250)}`, 'mount'),
    `${'d'.repeat(232)}_caf585c93977e17e.mount`,
  );
});

void test('the message about a parent in a path has the name of the path and not the path', () => {
  assert.throws(
    () => namedPathUnitName('/a/../b', 'mount', 'Where of [Mount]'),
    (error) =>
      error instanceof RangeError &&
      error.message.startsWith('Where of [Mount] ') &&
      !error.message.includes('/a/../b'),
  );
});

void test('isAbsolutePath refuses a relative path', () => {
  assert.equal(isAbsolutePath('home/me'), false);
});

/** One run of systemd-escape, and what it must give: the names that it prints, or `null` for a refusal. */
interface Run {
  args: string[];
  names: string[] | null;
}

/** Does all runs in one call of the engine. */
async function assertSystemdEscape(machine: Machine, runs: Run[]) {
  const stdout = await runProgram(
    machine,
    ROOT,
    `
      import { spawnSync } from 'node:child_process';
      const runs = ${JSON.stringify(runs.map(({ args }) => args))};
      const answers = runs.map((args) => {
        const { error, status, stdout } = spawnSync('systemd-escape', args, { encoding: 'utf8' });
        if (error) throw error;
        return status === 0 ? stdout.trimEnd().split(' ') : null;
      });
      console.log(JSON.stringify(answers));
    `,
  );
  assert.deepEqual(
    JSON.parse(stdout),
    runs.map(({ names }) => names),
  );
}

const SEED = 'systemd-escape 1';
const TEXTS = 400;
const PARTS = [
  ...['', '', '', '', '/', '/', '/', '.', '.', '-', '-', '\\', '@', ':', '_'],
  ...['a', 'Z', '0', ' ', '%', '$', '"', "'", '~', '\n', '\t', '\u0001'],
  ...['\u007f', '\u0080', 'é', 'م', '€', '\ufeff', '🎉', '/../', '/./'],
];

/** Texts of up to 12 parts, the same ones for the same seed. */
function generatedTexts(): string[] {
  const bytes = createHash('shake256', { outputLength: TEXTS * 12 })
    .update(SEED)
    .digest();
  return Array.from({ length: TEXTS }, (_, index) =>
    Array.from(
      bytes.subarray(index * 12, index * 12 + 12),
      (byte) => PARTS[byte % PARTS.length],
    ).join(''),
  );
}

/** One run for the texts that `name` takes, and one for each text that it refuses, because systemd-escape stops at the first refusal. */
function planRuns<T extends string>(
  options: string[],
  texts: T[],
  name: (text: T) => string,
): Run[] {
  const taken: string[] = [];
  const names: string[] = [];
  const refused: Run[] = [];
  for (const text of texts) {
    try {
      names.push(name(text));
      taken.push(text);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      refused.push({ args: [...options, '--', text], names: null });
    }
  }
  return [{ args: [...options, '--', ...taken], names }, ...refused];
}

void test(`both functions give what systemd-escape gives for the ${TEXTS} texts of the seed ${JSON.stringify(SEED)}`, async (t) => {
  await using machine = await startMachine(DEBIAN, t.signal);
  const texts = generatedTexts();

  await assertSystemdEscape(machine, [
    ...planRuns(['--template=w@.service'], texts, (text) =>
      instanceName('w@.service', text),
    ),
    ...planRuns(
      ['--path', '--suffix=mount'],
      texts.map((text): AbsolutePath => `/${text}`),
      (path) => pathUnitName(path, 'mount'),
    ),
  ]);
});
