/** src/app.test.ts, as node-app wrote it up to 0.8.846. */
export const appTestBefore = `import assert from 'node:assert/strict';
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
  assert.ok(body instanceof Object);
  assert.ok('cause' in body);
});
`;

/** The line that prisma added to the harness of 0.8.846 above the start of the server. */
export const databaseResourceBefore =
  '  const database = resources.use(await migrated.database());';

/** The entry that prisma added to the env of that harness. */
export const databaseEntryBefore =
  'CONNECTION_STRING: database.connectionString,';

/** The entries that auth added to the env of that harness. */
export const authEntriesBefore = [
  "BETTER_AUTH_SECRET: 'a-secret-that-signs-only-the-cookies-of-a-test',",
  "BETTER_AUTH_URL: 'http://localhost',",
];

/** The hosts that the telemetry MCP server of 0.8.846 answers. */
export const allowedHostsBefore = '127.0.0.1:*,localhost:*';
