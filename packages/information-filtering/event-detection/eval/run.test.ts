import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { Command } from '@zukhruf/process';

// The runner is a command, so the test runs it as one. --accept checks the
// design name against the scoreboard before it contacts the model, so the
// embedding endpoint here is a port that nothing listens on.
test('--accept with a design name that the scoreboard has refuses before the run, and does not crash', async () => {
  const result = await new Command(
    process.execPath,
    [join(import.meta.dirname, 'run.ts'), '--accept', '3130'],
    {
      env: {
        ...process.env,
        EVAL_EMBEDDING_URL_EMBEDDINGGEMMA_2: 'http://127.0.0.1:9/v1',
      },
      clock: globalThis,
    },
  ).run();

  assert.notEqual(result.exitCode, 0);
  assert.doesNotMatch(result.stderr, /ReferenceError/);
  assert.match(result.stderr, /Design 3130 is accepted already/);
});
