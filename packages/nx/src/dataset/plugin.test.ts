import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { workspace as temporaryWorkspace } from '../testing/workspace.ts';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/dataset'));

// Nx linked from zukhruf and the plugin entry in `nx.json`. The plugin stays
// in zukhruf, outside the probe, where Nx hashes no file (#7054).
const workspace = (signal: AbortSignal, files: Record<string, string>) =>
  temporaryWorkspace<{
    executor?: string;
    options: { command: string; cwd?: string };
    cache?: boolean;
    inputs?: unknown[];
    outputs?: string[];
    dependsOn?: string[];
  }>({
    files,
    plugins: [pluginEntry],
    links: ['nx'],
    packages: {},
    signal,
  });

const card = [
  '---',
  'configs:',
  '- config_name: pages',
  '  data_files:',
  '  - split: train',
  '    path: data/train.jsonl',
  '  - split: test',
  '    path: data/test.jsonl',
  '---',
  '# pages',
  '',
].join('\n');

// A dataset project as ladder holds one: the card, the data files of its
// splits, and the project's own code and manifest.
const dataset = (name: string) => ({
  [`packages/${name}/project.json`]: `{ "name": "${name}", "tags": ["type:dataset"] }\n`,
  [`packages/${name}/README.md`]: card,
  [`packages/${name}/data/train.jsonl`]: '{"id":1}\n',
  [`packages/${name}/data/test.jsonl`]: '{"id":2}\n',
  [`packages/${name}/src/index.ts`]: 'export const pages = 2;\n',
});

test('a project tagged type:dataset in its project.json or its package.json gets the dataset target, and an untagged one does not', async (t) => {
  await using probe = await workspace(t.signal, {
    ...dataset('pages'),
    'packages/ipay/package.json': `${JSON.stringify({ name: 'ipay', nx: { tags: ['type:dataset'] } })}\n`,
    'packages/ipay/README.md': card,
    'packages/notes/project.json':
      '{ "name": "notes", "tags": ["type:docs"] }\n',
    'packages/notes/data/train.jsonl': '{"id":1}\n',
  });

  const pages = await probe.targets('pages');
  const ipay = await probe.targets('ipay');
  const notes = await probe.targets('notes');

  assert.partialDeepStrictEqual(pages['dataset'], {
    executor: 'nx:run-commands',
    options: { cwd: 'packages/pages' },
    cache: true,
    outputs: [],
  });
  assert.deepEqual(pages['dataset']?.inputs, ['default']);
  assert.equal(pages['dataset']?.dependsOn, undefined);
  // The script of this package, from the project root.
  assert.match(
    pages['dataset']?.options.command ?? '',
    /^node "(\.\.\/)+.*\/dataset\/scripts\/check\.[jt]s"$/,
  );
  assert.notEqual(ipay['dataset'], undefined);
  assert.equal(notes['dataset'], undefined);
});

test('the dataset target passes a folder whose card names every data file and prints nothing', async (t) => {
  await using probe = await workspace(t.signal, dataset('pages'));

  const run = await probe.nx('run', 'pages:dataset', '--skip-nx-cache');

  assert.equal(run.exitCode, 0, run.output);
  assert.doesNotMatch(run.output, /README\.md:|names this data file/);
});

test('the dataset target fails on a data file that no split names, and names the file', async (t) => {
  await using probe = await workspace(t.signal, {
    ...dataset('pages'),
    'packages/pages/data/dev.jsonl': '{"id":3}\n',
  });

  const run = await probe.nx('run', 'pages:dataset', '--skip-nx-cache');

  assert.notEqual(run.exitCode, 0, run.output);
  assert.match(
    run.output,
    /data\/dev\.jsonl: no split of any config in README\.md names this data file\./,
  );
});
