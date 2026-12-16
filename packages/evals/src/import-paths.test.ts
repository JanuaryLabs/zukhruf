import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';
import { notInstalled } from '@zukhruf/testing/preload';

// The third-party dependencies of a family are optional peers (ADR 0001,
// rule 3), so a user of another import path does not install them. The
// child sees each hidden package as not installed, as such a user sees the
// package.
const importPath = async (path: string, hidden: readonly string[]) => {
  const run = await new Command(
    process.execPath,
    [
      ...hidden.flatMap((name) => ['--import', notInstalled(name)]),
      '--input-type=module',
      '--eval',
      `await import('${path}');`,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError(`import(${path})`, run);
};

const peers: Readonly<Record<string, readonly string[]>> = {
  '@zukhruf/evals/structured': ['@cfworker/json-schema', 'munkres'],
  '@zukhruf/evals/classification': [],
  '@zukhruf/evals/ranking': [],
  '@zukhruf/evals/hugging-face': [],
  '@zukhruf/evals/report': ['mdast-util-gfm-table', 'mdast-util-to-markdown'],
};
const allPeers = Object.values(peers).flat();

test('the core imports when no peer of a family is installed', async () => {
  await importPath('@zukhruf/evals', allPeers);
});

test('./promptfoo imports when no peer of a family is installed', async () => {
  await importPath('@zukhruf/evals/promptfoo', allPeers);
});

void test.each(Object.entries(peers), ([path, own]) =>
  test(`${path} imports with its peers and without the peers of the other family, and needs each one of its own`, async () => {
    await importPath(
      path,
      allPeers.filter((peer) => !own.includes(peer)),
    );
    for (const peer of own) {
      await assert.rejects(
        importPath(path, [peer]),
        (error: unknown) =>
          error instanceof ExitError &&
          error.stderr.includes(`Cannot find package '${peer}'`),
      );
    }
  }),
);
