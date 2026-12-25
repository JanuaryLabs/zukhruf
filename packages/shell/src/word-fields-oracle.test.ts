import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { test } from '@zukhruf/parameterized-test';

import { ShellParser } from './index.ts';
import { nth } from './nth.ts';
import { findShell } from './testing/real-shells.ts';
import {
  FOUND,
  batchLine,
  batchStart,
  generatedWords,
  holds,
  realFields,
  walkFields,
} from './testing/word-fields.ts';

// Which fields the shell makes of a word comes from real bash, and the words from a generator
// (ADR 0015): the walk may call the fields unknown, but what it says of them must hold.

const SH_SYNTAX = await WebAssembly.compile(
  await readFile(fileURLToPath(import.meta.resolve('sh-syntax/main.wasm'))),
);

// Words of one to four parts, 25 to a setup. A new seed gives other words: put a word that it
// finds in FOUND.
const SEED = 'field-oracle';

void test.each(
  [
    ...FOUND.map(
      (batch) =>
        [`${JSON.stringify(batch.setup.line)}, found before`, batch] as const,
    ),
    ...[...generatedWords(SEED, 100, 25)].map(
      (batch, i) => [`batch ${i} of seed ${SEED}`, batch] as const,
    ),
  ],
  ([name, batch]) =>
    test(`the walk says nothing false of the fields bash makes of the words of ${name}`, async (t) => {
      // Arrange
      const shell = await findShell('bash', t.signal);
      if (shell.kind === 'missing') {
        // A machine that must run every shell fails where one is missing (see shell-oracle.test.ts).
        assert.notEqual(process.env['REQUIRE_SHELLS'], '1', shell.reason);
        t.skip(shell.reason);
        return;
      }
      const real = await realFields(shell, batch, t.signal);
      const line = new ShellParser(SH_SYNTAX).parse(batchLine(batch), 'bash');

      // Act
      const said = walkFields(
        await Array.fromAsync(line.walk(batchStart(batch))),
      );

      // Assert
      assert.ok(real.size > 0, `bash printed no word of ${batchLine(batch)}`);
      assert.equal(said.length, batch.words.length);
      assert.deepEqual(
        [...real]
          .map(([i, bash]) => ({
            setup: batch.setup,
            word: nth(batch.words, i).join(''),
            bash,
            walk: nth(said, i),
          }))
          .filter(({ bash, walk }) => !holds(walk, bash)),
        [],
      );
    }),
);
