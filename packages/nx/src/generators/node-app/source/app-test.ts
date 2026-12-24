/** The lines of app.test.ts that check the body of an unknown route. */
export const causeAssertionsTs = `  assert.ok(body instanceof Object);
  assert.ok('cause' in body);
`;

export const appTestTs = `import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startServer } from './testing/server.ts';

test('answers the health check on the API base path, with no build sha outside an image', async (t) => {
  await using server = await startServer({ signal: t.signal });

  const response = await fetch(\`\${server.url}/api/healthz\`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', sha: null });
});

test('rejects unknown API routes with a JSON cause', async (t) => {
  await using server = await startServer({ signal: t.signal });

  const response = await fetch(\`\${server.url}/api/nope\`);

  assert.equal(response.status, 404);
  const body: unknown = await response.json();
${causeAssertionsTs}});
`;
