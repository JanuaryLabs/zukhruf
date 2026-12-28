/** The lines of app.test.ts that check the body of an unknown route. */
export const causeAssertionsTs = `  assert.ok(body instanceof Object);
  assert.ok('cause' in body);
`;

/** `service` is the name of the app in compose.yml. */
export const appTestTs = (
  service: string,
): string => `import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ComposeStackStartError, startServer } from './testing/stack.ts';

test('answers the health check on the API base path with the commit of the image', async (t) => {
  await using server = await startServer(t);

  const response = await server.fetch(\`\${server.url}/api/healthz\`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', sha: 'test' });
});

test('rejects unknown API routes with a JSON cause', async (t) => {
  await using server = await startServer(t);

  const response = await server.fetch(\`\${server.url}/api/nope\`);

  assert.equal(response.status, 404);
  const body: unknown = await response.json();
${causeAssertionsTs}});

test('ends with exit code 143 when it is stopped', async (t) => {
  await using server = await startServer(t);

  assert.equal(await server.stop(), 143);
});

test('does not start with a variable that env.ts refuses', async (t) => {
  await assert.rejects(
    startServer(t, { variables: { DEPLOYMENT_ENVIRONMENT: 'laptop' } }),
    (error) => {
      assert.ok(error instanceof ComposeStackStartError);
      assert.partialDeepStrictEqual(error.services, [
        { name: '${service}', state: 'exited', exitCode: 1 },
      ]);
      return true;
    },
  );
});
`;
