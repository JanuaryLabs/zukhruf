import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('the app sends no Server-Timing header: app.ts has no timing() of hono/timing (#6008)', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.doesNotMatch(app, /hono\/timing|timing\(/);
});

test('CORS allows only the origins of ALLOWED_ORIGINS, and reflects no other', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  // A request with no Origin returns before ALLOWED_ORIGINS is read: CI runs
  // the app test with no .env, where it is unset (meddit a79dc5c).
  assert.match(
    app,
    /cors\(\{\n\s+origin: \(origin\) => \{\n(?:\s+\/\/.*\n)*\s+if \(!origin\) return '';\n\s+const allowed = process\.env\.ALLOWED_ORIGINS\.split\(','\);\n\s+return allowed\.map\(\(entry\) => entry\.trim\(\)\)\.includes\(origin\)\n\s+\? origin\n\s+: '';\n\s+\},\n\s+credentials: true,/,
  );
  assert.doesNotMatch(app, /return origin;/);
});

test('a 500 answers with a fixed body, and the error goes only to the log', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  const fallback = app.slice(
    app.lastIndexOf('// The log has the error; the response never carries it.'),
  );
  assert.match(
    fallback,
    /^\/\/ The log has the error; the response never carries it\.\n\s+return c\.json\(\n\s+\{\n\s+error: 'Internal Server Error',\n\s+cause: \{ code: 'api\/internal', detail: 'Unexpected error' \},\n\s+\},\n\s+500,\n\s+\);/,
  );
  assert.doesNotMatch(app, /String\(error\)/);
  // The evlog middleware logs c.error; a log call in onError would add a
  // second copy of the error, or a cause and a requestLogs entry beside it.
  assert.doesNotMatch(app, /c\.get\('log'\)/);
});
