import assert from 'node:assert/strict';

import {
  type NxJsonConfiguration,
  type Tree,
  readJson,
  updateJson,
  writeJson,
} from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { initializedTree } from '../../testing/generator-tree.ts';
import addApiReportChecks from './add-api-report-checks.ts';

const prePushPath = '.husky/pre-push.ts';

const commitMsgPath = '.husky/commit-msg.ts';

const prePush = `#!/usr/bin/env node
import {
  Build,
  MergeUpstream,
  NewestRelease,
  prePush,
} from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new NewestRelease({ scope: '@zukhruf' }),
  new Build({ env: { NODE_ENV: 'production' } }),
]);
`;

const commitMsg = `#!/usr/bin/env node
import {
  NoAttributionTrailer,
  NoBreakingChange,
  NxReleaseScope,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new NxReleaseScope(),
  new NoBreakingChange(),
  new NoAttributionTrailer(),
]);
`;

/**
 * A workspace as init wrote it at 0.8.487: its hooks, an nx.json with no
 * api-report plugin and a .prettierignore with no API reports.
 */
async function olderTree(): Promise<Tree> {
  const tree = await initializedTree();
  tree.write(prePushPath, prePush);
  tree.write(commitMsgPath, commitMsg);
  updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: (nxJson.plugins ?? []).filter(
      (entry) => entry !== '@zukhruf/nx/api-report',
    ),
  }));
  tree.write(
    '.prettierignore',
    (tree.read('.prettierignore', 'utf8') ?? '').replace(
      '**/etc/*.api.md\n',
      '',
    ),
  );
  return tree;
}

function plugins(tree: Tree): unknown[] {
  return readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
}

function ignored(tree: Tree): string[] {
  return (tree.read('.prettierignore', 'utf8') ?? '').split('\n');
}

test('the hooks, nx.json and .prettierignore that init wrote before get the api-report checks', async () => {
  const tree = await olderTree();

  const { nextSteps } = await addApiReportChecks(tree);

  assert.equal(
    tree.read(prePushPath, 'utf8'),
    `#!/usr/bin/env node
import {
  Build,
  MergeUpstream,
  NewestRelease,
  prePush,
} from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new NewestRelease({ scope: '@zukhruf' }),
  new Build({
    targets: ['build', 'api-report'],
    env: { NODE_ENV: 'production' },
  }),
]);
`,
  );
  assert.equal(
    tree.read(commitMsgPath, 'utf8'),
    `#!/usr/bin/env node
import {
  ConsumerItems,
  FixTest,
  NoAttributionTrailer,
  NoBreakingChange,
  NxReleaseScope,
  ReleaseType,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new NxReleaseScope(),
  new NoBreakingChange(),
  new NoAttributionTrailer(),
  new ReleaseType(),
  new FixTest(),
  new ConsumerItems(),
]);
`,
  );
  assert.equal(
    plugins(tree).filter((entry) => entry === '@zukhruf/nx/api-report').length,
    1,
  );
  assert.equal(
    ignored(tree).filter((line) => line === '**/etc/*.api.md').length,
    1,
  );
  assert.deepEqual(nextSteps, [
    `add-api-report-checks: ${commitMsgPath} runs new ReleaseType(), new FixTest(), new ConsumerItems()`,
    `add-api-report-checks: ${prePushPath} builds 'api-report'`,
  ]);
});

test('nx.json gets the plugin right after @zukhruf/nx/test, before the plugins that app generators added, as a fresh init places it', async () => {
  const fresh = await initializedTree();
  const apps = [
    '@nx/js/tsx',
    { plugin: '@nx/vite/plugin', options: { buildTargetName: 'build' } },
  ];
  updateJson<NxJsonConfiguration>(fresh, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: [...(nxJson.plugins ?? []), ...apps],
  }));
  const tree = await olderTree();
  updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: [...(nxJson.plugins ?? []), ...apps],
  }));

  await addApiReportChecks(tree);

  assert.deepEqual(plugins(tree), plugins(fresh));
});

test('nx.json comes out as a fresh init writes it when the hooks have every step already', async () => {
  const tree = await initializedTree();
  const fresh = tree.read('nx.json', 'utf8');
  updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: (nxJson.plugins ?? []).filter(
      (entry) => entry !== '@zukhruf/nx/api-report',
    ),
  }));

  await addApiReportChecks(tree);

  assert.equal(tree.read('nx.json', 'utf8'), fresh);
});

test('nx.json gets the plugin right after the plugins of init when an older dokploy left @zukhruf/nx/opentofu last', async () => {
  const init = [
    '@nx/js/typescript',
    '@nx/eslint/plugin',
    '@zukhruf/nx/lint',
    '@zukhruf/nx/format',
    '@zukhruf/nx/test',
  ];
  const others = ['@nx/vite/plugin', '@nx/vitest', '@zukhruf/nx/opentofu'];
  const tree = await olderTree();
  writeJson(tree, 'nx.json', { plugins: [...init, ...others] });

  await addApiReportChecks(tree);

  assert.deepEqual(readJson<NxJsonConfiguration>(tree, 'nx.json').plugins, [
    ...init,
    '@zukhruf/nx/api-report',
    ...others,
  ]);
});

test('a second run changes nothing and gives no next step', async () => {
  const tree = await olderTree();
  await addApiReportChecks(tree);
  const once = new Map(
    [prePushPath, commitMsgPath, 'nx.json', '.prettierignore'].map((path) => [
      path,
      tree.read(path, 'utf8'),
    ]),
  );
  const { nextSteps } = await addApiReportChecks(tree);

  for (const [path, content] of once) {
    assert.equal(tree.read(path, 'utf8'), content, path);
  }
  assert.deepEqual(nextSteps, []);
});

test('a commit-msg that names some of the steps gets only the others, last', async () => {
  const tree = await olderTree();
  tree.write(
    commitMsgPath,
    `#!/usr/bin/env node
import { FixTest, NxReleaseScope, commitMsg } from '@zukhruf/git-hooks';

await commitMsg([new FixTest(), new NxReleaseScope()]);
`,
  );
  await addApiReportChecks(tree);

  assert.equal(
    tree.read(commitMsgPath, 'utf8'),
    `#!/usr/bin/env node
import {
  ConsumerItems,
  FixTest,
  NxReleaseScope,
  ReleaseType,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new FixTest(),
  new NxReleaseScope(),
  new ReleaseType(),
  new ConsumerItems(),
]);
`,
  );
});

test('a commit-msg with no commitMsg of @zukhruf/git-hooks stays and is named in a next step', async () => {
  const tree = await olderTree();
  const hook = `#!/usr/bin/env node
import { execSync } from 'node:child_process';

execSync('npx commitlint --edit', { stdio: 'inherit' });
`;
  tree.write(commitMsgPath, hook);
  const { nextSteps } = await addApiReportChecks(tree);

  assert.equal(tree.read(commitMsgPath, 'utf8'), hook);
  assert.deepEqual(nextSteps, [
    `add-api-report-checks: ${commitMsgPath} has no commitMsg([…]) of @zukhruf/git-hooks, so it stays; add new ReleaseType(), new FixTest(), new ConsumerItems() to its steps by hand (ADR 0034).`,
    `add-api-report-checks: ${prePushPath} builds 'api-report'`,
  ]);
});

void test.each(
  [
    {
      build: 'new Build()',
      built: "new Build({ targets: ['build', 'api-report'] })",
    },
    {
      build: "new Build({ targets: ['lint', 'build'] })",
      built: "new Build({ targets: ['lint', 'build', 'api-report'] })",
    },
    {
      build: 'new Build({ targets: [] })',
      built: "new Build({ targets: ['api-report'] })",
    },
  ],
  ({ build, built }) =>
    test(`the pre-push ${build} builds api-report`, async () => {
      const tree = await olderTree();
      tree.write(
        prePushPath,
        `import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([${build}]);
`,
      );
      await addApiReportChecks(tree);

      assert.equal(
        tree.read(prePushPath, 'utf8'),
        `import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([${built}]);
`,
      );
    }),
);

void test.each(
  [
    {
      targets: 'a variable',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';

const targets = ['build'];

await prePush([new Build({ targets })]);
`,
    },
    {
      targets: 'a spread',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';

const options = { targets: ['build'] };

await prePush([new Build({ ...options })]);
`,
    },
    {
      targets: 'a Build of another module',
      hook: `import { prePush } from '@zukhruf/git-hooks';

import { Build } from './build.ts';

await prePush([new Build()]);
`,
    },
  ],
  ({ targets, hook }) =>
    test(`a pre-push whose Build targets are ${targets} stays and is named in a next step`, async () => {
      const tree = await olderTree();
      tree.write(prePushPath, hook);
      const { nextSteps } = await addApiReportChecks(tree);

      assert.equal(tree.read(prePushPath, 'utf8'), hook);
      assert.deepEqual(nextSteps, [
        `add-api-report-checks: ${commitMsgPath} runs new ReleaseType(), new FixTest(), new ConsumerItems()`,
        `add-api-report-checks: ${prePushPath} has no new Build({ targets: […] }) of @zukhruf/git-hooks, so it stays; add 'api-report' to the targets it builds by hand (ADR 0034).`,
      ]);
    }),
);

test('a repo whose nx.json init did not write gets the steps, but no plugin, ignore line, Build target or report notice', async () => {
  const tree = await olderTree();
  writeJson(tree, 'nx.json', { plugins: ['@nx/js/typescript'] });
  writeJson(tree, 'packages/a/package.json', {
    name: '@acme/a',
    exports: { '.': { types: './dist/index.d.ts' } },
  });
  const ignore = tree.read('.prettierignore', 'utf8');
  const { nextSteps } = await addApiReportChecks(tree);

  assert.deepEqual(plugins(tree), ['@nx/js/typescript']);
  assert.equal(tree.read('.prettierignore', 'utf8'), ignore);
  assert.equal(tree.read(prePushPath, 'utf8'), prePush);
  assert.match(tree.read(commitMsgPath, 'utf8') ?? '', /new ConsumerItems\(\)/);
  assert.deepEqual(nextSteps, [
    `add-api-report-checks: ${commitMsgPath} runs new ReleaseType(), new FixTest(), new ConsumerItems()`,
  ]);
});

test('a repo with published packages is told to commit their API reports', async () => {
  const tree = await olderTree();
  const types = { '.': { types: './dist/index.d.ts' } };
  writeJson(tree, 'packages/b/package.json', {
    name: '@acme/b',
    exports: types,
  });
  writeJson(tree, 'packages/a/package.json', {
    name: '@acme/a',
    exports: types,
  });
  writeJson(tree, 'packages/internal/package.json', {
    name: '@acme/internal',
    private: true,
    exports: types,
  });
  writeJson(tree, 'apps/api/package.json', { name: '@acme/api' });
  const { nextSteps } = await addApiReportChecks(tree);

  assert.deepEqual(nextSteps, [
    `add-api-report-checks: ${commitMsgPath} runs new ReleaseType(), new FixTest(), new ConsumerItems()`,
    `add-api-report-checks: ${prePushPath} builds 'api-report'`,
    'add-api-report-checks: @acme/a, @acme/b are published, and the pre-push Build now checks the API report of each; run npx nx run-many -t api-report:update and commit the etc/*.api.md files before the next push (ADR 0034).',
  ]);
});

test('a repo with no published package is told nothing', async () => {
  const tree = await olderTree();
  writeJson(tree, 'packages/internal/package.json', {
    name: '@acme/internal',
    private: true,
    exports: { '.': { types: './dist/index.d.ts' } },
  });
  const { nextSteps } = await addApiReportChecks(tree);

  assert.deepEqual(nextSteps, [
    `add-api-report-checks: ${commitMsgPath} runs new ReleaseType(), new FixTest(), new ConsumerItems()`,
    `add-api-report-checks: ${prePushPath} builds 'api-report'`,
  ]);
});
