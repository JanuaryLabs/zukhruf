import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';

import { Dataset } from '@google-cloud/bigquery';

import { TemporaryFiles } from '@zukhruf/fs';
import { type Message, NodeCommand } from '@zukhruf/process';

import { BigQuery } from './bigquery.ts';

test('BigQuery datasets isolate queries and dispose independently', async (t) => {
  const projectId = process.env['ZUKHRUF_TESTING_BIGQUERY_PROJECT_ID'];
  const location = process.env['ZUKHRUF_TESTING_BIGQUERY_LOCATION'];
  if (
    projectId === undefined ||
    projectId === '' ||
    location === undefined ||
    location === ''
  ) {
    t.skip(
      'Set ZUKHRUF_TESTING_BIGQUERY_PROJECT_ID and ZUKHRUF_TESTING_BIGQUERY_LOCATION',
    );
    return;
  }
  const bigquery = new BigQuery({ projectId, location });
  const resources = new AsyncDisposableStack();
  try {
    const first = resources.use(await bigquery.dataset());
    const second = resources.use(await bigquery.dataset());
    assert.ok(first.dataset instanceof Dataset);
    assert.notEqual(first.dataset.id, second.dataset.id);
    assert.equal(first.dataset.projectId, projectId);
    assert.equal(first.dataset.location, location);

    const written: unknown[] = [];
    for (const [database, value] of [
      [first, 1],
      [second, 2],
    ] as const) {
      await database.dataset.query(
        `CREATE TABLE records AS SELECT ${value} AS value`,
      );
      const [rows] = await database.dataset.query('SELECT value FROM records');
      written.push(rows);
      await database.dataset.createQueryJob({
        query: 'SELECT value FROM records',
        dryRun: true,
      });
    }
    assert.deepEqual(written, [[{ value: 1 }], [{ value: 2 }]]);

    const { cleanup } = first;
    await cleanup();
    await cleanup();
    assert.equal((await first.dataset.exists())[0], false);
    const [rows] = await second.dataset.query('SELECT value FROM records');
    assert.deepEqual(rows, [{ value: 2 }]);
    await second.cleanup();
    assert.equal((await second.dataset.exists())[0], false);
  } finally {
    await resources.disposeAsync();
  }
});

test('BigQuery scope failure removes its dataset, tables and views', async (t) => {
  const projectId = process.env['ZUKHRUF_TESTING_BIGQUERY_PROJECT_ID'];
  const location = process.env['ZUKHRUF_TESTING_BIGQUERY_LOCATION'];
  if (
    projectId === undefined ||
    projectId === '' ||
    location === undefined ||
    location === ''
  ) {
    t.skip(
      'Set ZUKHRUF_TESTING_BIGQUERY_PROJECT_ID and ZUKHRUF_TESTING_BIGQUERY_LOCATION',
    );
    return;
  }
  const database = await new BigQuery({ projectId, location }).dataset();
  const failure = new Error('intentional test failure');
  try {
    const failingScope = async () => {
      await using scoped = database;
      await scoped.dataset.query(`
        CREATE TABLE records AS SELECT 1 AS value;
        CREATE VIEW visible_records AS SELECT * FROM records;
      `);
      throw failure;
    };
    await assert.rejects(failingScope, (error) => error === failure);
    assert.equal((await database.dataset.exists())[0], false);
  } finally {
    await database.cleanup();
  }
});

/**
 * Runs the BigQuery fixture in a child Node.js, where the msw area answers
 * the BigQuery API: an interception refuses each connection of its process to
 * a non-loopback address from then on (ADR 0029), which would break the live
 * tests of this file. `script` declares `handlers` and an async `act()`; the
 * child sends what `act()` returns and each request that the interception
 * recorded. With no credentials and no metadata server, the client sends its
 * requests without a token, so no request goes to Google's auth endpoints.
 */
async function inChild(t: TestContext, script: string): Promise<Message> {
  await using config = await new TemporaryFiles().directory('bigquery-');
  const source = `
    import { HttpResponse, http } from ${JSON.stringify(import.meta.resolve('msw'))};
    import { Msw } from ${JSON.stringify(new URL('../msw/msw.ts', import.meta.url).href)};
    import { BigQuery } from ${JSON.stringify(new URL('./bigquery.ts', import.meta.url).href)};
    const datasets = 'https://bigquery.googleapis.com/bigquery/v2/projects/test-project/datasets';
    ${script}
    const interception = new Msw().intercept(...handlers);
    const outcome = await act();
    await interception.cleanup();
    const requests = interception.requests.map(({ method, url }) => {
      const { pathname, searchParams } = new URL(url);
      return { method, path: pathname, query: Object.fromEntries(searchParams) };
    });
    process.send({ type: 'ended', ...outcome, requests });
  `;
  await using child = await new NodeCommand(source, {
    name: 'bigquery',
    env: {
      ...process.env,
      GOOGLE_APPLICATION_CREDENTIALS: undefined,
      CLOUDSDK_CONFIG: config.path,
      METADATA_SERVER_DETECTION: 'none',
    },
    clock: globalThis,
  }).start({ signal: t.signal });
  return await child.next('ended', { signal: t.signal });
}

test('BigQuery acquisition failures reject without deleting an unowned dataset', async (t) => {
  const ended = await inChild(
    t,
    `
    const handlers = [
      http.post(datasets, () =>
        HttpResponse.json(
          {
            error: {
              code: 403,
              message: 'dataset creation denied',
              errors: [{ message: 'dataset creation denied', domain: 'global', reason: 'accessDenied' }],
              status: 'PERMISSION_DENIED',
            },
          },
          { status: 403 },
        ),
      ),
    ];
    const act = () =>
      new BigQuery({ projectId: 'test-project', location: 'EU' })
        .dataset()
        .then(() => ({}), (error) => ({ rejection: error.message }));
    `,
  );

  assert.deepEqual(ended, {
    type: 'ended',
    rejection: 'dataset creation denied',
    requests: [
      {
        method: 'POST',
        path: '/bigquery/v2/projects/test-project/datasets',
        query: { prettyPrint: 'false' },
      },
    ],
  });
});

test('BigQuery cleanup forwards recursive deletion and reports its failure', async (t) => {
  const ended = await inChild(
    t,
    `
    const handlers = [
      http.post(datasets, async ({ request }) => {
        const { datasetReference } = await request.json();
        return HttpResponse.json({
          kind: 'bigquery#dataset',
          id: 'test-project:' + datasetReference.datasetId,
          datasetReference,
          location: 'EU',
        });
      }),
      http.delete(datasets + '/:datasetId', () =>
        HttpResponse.json(
          {
            error: {
              code: 403,
              message: 'dataset deletion denied',
              errors: [{ message: 'dataset deletion denied', domain: 'global', reason: 'accessDenied' }],
              status: 'PERMISSION_DENIED',
            },
          },
          { status: 403 },
        ),
      ),
    ];
    const act = async () => {
      const database = await new BigQuery({ projectId: 'test-project', location: 'EU' }).dataset();
      const reason = (error) => error.message;
      return {
        dataset: database.dataset.id,
        first: await database.cleanup().then(() => 'resolved', reason),
        second: await database.cleanup().then(() => 'resolved', reason),
      };
    };
    `,
  );

  const { dataset } = ended;
  assert.equal(typeof dataset, 'string');
  assert.deepEqual(ended, {
    type: 'ended',
    dataset,
    first: 'dataset deletion denied',
    second: 'resolved',
    requests: [
      {
        method: 'POST',
        path: '/bigquery/v2/projects/test-project/datasets',
        query: { prettyPrint: 'false' },
      },
      {
        method: 'DELETE',
        path: `/bigquery/v2/projects/test-project/datasets/${String(dataset)}`,
        query: { deleteContents: 'true', prettyPrint: 'false' },
      },
    ],
  });
});
