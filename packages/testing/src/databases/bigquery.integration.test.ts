import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { type Message, NodeCommand } from '@zukhruf/process';

/**
 * Runs the BigQuery fixture in a child Node.js, where the msw area answers
 * the BigQuery API: an interception refuses each connection of its process to
 * a non-loopback address from then on (ADR 0029), so it has a process of its
 * own. `script` declares `handlers` and an async `act()`; the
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
