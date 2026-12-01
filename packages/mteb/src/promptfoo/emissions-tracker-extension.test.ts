import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';
import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

const source = (path: string) => new URL(path, import.meta.url).href;

// A promptfoo eval of the BM25 fixture (40 documents, 20 queries) whose
// config tracks it with the extension.
const FILES = {
  'package.json': '{"type":"module"}',
  'task.ts': `import { AbsTaskRetrieval, TaskMetadata } from '${source('../index.ts')}';

export class Bm25Fixture extends AbsTaskRetrieval {
  constructor() {
    super({
      metadata: new TaskMetadata({
        name: 'Bm25Fixture',
        description: 'The BM25 fixture of @zukhruf/mteb.',
        dataset: { path: ${JSON.stringify(join(import.meta.dirname, '../models/model-implementations/fixtures/bm25'))}, revision: '1' },
        type: 'Retrieval',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      }),
    });
  }
}
`,
  'provider.ts': `import { bm25S } from '${source('../index.ts')}';
import { RetrievalProvider } from '${source('./index.ts')}';
import { Bm25Fixture } from './task.ts';

export default RetrievalProvider.of({ task: new Bm25Fixture(), model: () => bm25S.loadModel() });
`,
  'tests.ts': `import { retrievalTests } from '${source('./index.ts')}';
import { Bm25Fixture } from './task.ts';

export default () => retrievalTests(new Bm25Fixture());
`,
  'co2.ts': `import { EmissionsTrackerExtension } from '${source('./index.ts')}';

export default EmissionsTrackerExtension.of({ clock: globalThis });
`,
  'promptfooconfig.ts': `export default {
  prompts: ['{{query}}'],
  providers: ['file://provider.ts'],
  tests: 'file://tests.ts',
  extensions: ['file://co2.ts:beforeAll', 'file://co2.ts:afterAll'],
};
`,
};

// The columns of codecarbon 2.8.4's emissions.csv: the fields of
// output_methods/emissions_data.py EmissionsData, in their order.
const COLUMNS = [
  'timestamp',
  'project_name',
  'run_id',
  'experiment_id',
  'duration',
  'emissions',
  'emissions_rate',
  'cpu_power',
  'gpu_power',
  'ram_power',
  'cpu_energy',
  'gpu_energy',
  'ram_energy',
  'energy_consumed',
  'country_name',
  'country_iso_code',
  'region',
  'cloud_provider',
  'cloud_region',
  'os',
  'python_version',
  'codecarbon_version',
  'cpu_count',
  'cpu_model',
  'gpu_count',
  'gpu_model',
  'longitude',
  'latitude',
  'ram_total_size',
  'tracking_mode',
  'on_cloud',
  'pue',
];

// The records of a CSV that pandas wrote: fields split at commas outside
// double quotes, "" inside quotes as one quote.
function csvRecords(text: string): string[][] {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) =>
      [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/gu)].map(
        ([, field = '']) =>
          field.startsWith('"')
            ? field.slice(1, -1).replaceAll('""', '"')
            : field,
      ),
    );
}

// The environment of a run: a temporary folder of its own for codecarbon's
// lock, so no other codecarbon run on the machine meets it, and a proxy that
// refuses each request, so the tracker reads no location of the machine and
// takes codecarbon's grid of Quebec, Canada.
const isolated = (temporary: string) => ({
  TMPDIR: temporary,
  NODE_USE_ENV_PROXY: '1',
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
});

// One eval in the folder, and its id.
async function evalId(
  folder: PromptfooFolder,
  signal: AbortSignal,
): Promise<string> {
  await folder.run(
    [
      'eval',
      '-c',
      'promptfooconfig.ts',
      '--no-cache',
      '--no-table',
      '--no-progress-bar',
      '-o',
      'out.json',
    ],
    { signal },
  );
  const out: { readonly evalId: string } = JSON.parse(
    await folder.read('out.json'),
  );
  return out.evalId;
}

test("the extension appends codecarbon's emissions.csv row of each eval, whose run_id is the eval's id", async (t) => {
  // Arrange
  await using temporary = await new TemporaryFiles().directory('mteb-co2-');
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: FILES,
    env: isolated(temporary.path),
  });

  // Act
  const first = await evalId(folder, t.signal);
  const afterFirst = csvRecords(await folder.read('emissions.csv'));
  const second = await evalId(folder, t.signal);
  const afterSecond = csvRecords(await folder.read('emissions.csv'));

  // Assert
  assert.notEqual(first, second);
  assert.deepEqual(afterFirst[0], COLUMNS);
  assert.deepEqual(afterSecond[0], COLUMNS);
  const field = (row: readonly string[] | undefined, column: string) =>
    row?.[COLUMNS.indexOf(column)];
  assert.deepEqual(
    afterFirst.slice(1).map((row) => field(row, 'run_id')),
    [first],
  );
  assert.deepEqual(
    afterSecond.slice(1).map((row) => field(row, 'run_id')),
    [first, second],
  );
  for (const row of afterSecond.slice(1)) {
    assert.equal(row.length, COLUMNS.length);
    assert.equal(field(row, 'project_name'), 'codecarbon');
    assert.equal(field(row, 'codecarbon_version'), '2.8.4');
    // The measurement is real, so only its signs are known: the run took
    // time, and the CPU and the RAM used energy that became emissions.
    for (const column of ['duration', 'cpu_energy', 'ram_energy', 'emissions'])
      assert.ok(Number(field(row, column)) > 0, `${column} must be above 0`);
  }
});

test("while another codecarbon run holds the lock, the eval passes, emissions.csv gets no row, and a NoEmissionsRowWarning carries codecarbon's error", async (t) => {
  // Arrange
  await using temporary = await new TemporaryFiles().directory('mteb-co2-', {
    files: { '.codecarbon.lock': '' },
  });
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: FILES,
    env: isolated(temporary.path),
  });

  // Act
  const run = await folder.run(
    [
      'eval',
      '-c',
      'promptfooconfig.ts',
      '--no-cache',
      '--no-table',
      '--no-progress-bar',
    ],
    { signal: t.signal },
  );

  // Assert
  assert.match(
    run.stderr,
    /NoEmissionsRowWarning: The eval has no emissions row: Another instance of codecarbon is probably running as we find `[^`]*\.codecarbon\.lock`/u,
  );
  await assert.rejects(folder.read('emissions.csv'), { code: 'ENOENT' });
});

const exitingTracker = `
import { existsSync, mkdirSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockWarning } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
import { EmissionsTrackerExtension } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};

process.on('warning', (warning) => {
  if (warning.name !== 'LockWarning') return;
  const { name, code, detail, message, cause } = warning;
  writeSync(1, JSON.stringify({ instance: warning instanceof LockWarning, name, code, detail, message, cause: { code: cause?.code, message: cause?.message } }) + '\\n');
});

const lockfile = join(tmpdir(), '.codecarbon.lock');
await EmissionsTrackerExtension.of({ clock: globalThis }).beforeAll();
const held = setInterval(() => {
  if (!existsSync(lockfile)) return;
  clearInterval(held);
  rmSync(lockfile);
  mkdirSync(lockfile);
  process.exit(0);
}, 1);
`;

test('with the extension tracking, a release of the lock at exit that fails is a LockWarning with its code and the lock file, and the failure as its cause', async (t) => {
  // Arrange: the program's own temporary folder holds its codecarbon lock,
  // so no other run on the machine meets it.
  // Platform setup that no operation exposes: TMPDIR, TMP and TEMP stand in
  // for the machine's temporary folder, where codecarbon puts its lock, and
  // exitingTracker swaps the lock file for a folder from a 1 ms interval, so
  // the unlink at exit fails. No operation of the extension takes the lock's
  // folder or makes its release fail, and a failed release is what the
  // LockWarning reports.
  await using folder = await new TemporaryFiles().directory('mteb-co2-');
  const temporary = {
    TMPDIR: folder.path,
    TMP: folder.path,
    TEMP: folder.path,
  };

  // Act
  const run = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', exitingTracker],
    { env: { ...process.env, ...temporary }, clock: globalThis },
  ).run({ signal: t.signal });

  // Assert
  assert.equal(run.exitCode, 0, run.stderr);
  const warnings: unknown[] = run.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
  assert.equal(warnings.length, 1);
  const [warning] = warnings;
  assert.ok(
    typeof warning === 'object' && warning !== null && 'cause' in warning,
  );
  const { cause, ...rest } = warning;
  assert.ok(
    typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      'message' in cause,
  );
  assert.deepEqual(rest, {
    instance: true,
    name: 'LockWarning',
    code: 'ZUKHRUF_MTEB_LOCK_RELEASE_FAILED',
    detail: `lockfile: ${join(folder.path, '.codecarbon.lock')}`,
    message: `The release of the lock at exit failed, and the next lock is released: ${String(cause.message)}`,
  });
  assert.ok(
    ['EPERM', 'EISDIR'].includes(String(cause.code)),
    `the unlink of the folder must be the cause, not ${JSON.stringify(cause)}`,
  );
});
