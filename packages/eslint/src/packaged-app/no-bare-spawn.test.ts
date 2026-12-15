import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Linter } from 'eslint';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-bare-spawn.ts';

test('no-bare-spawn', async () => {
  await using workspace = await fixtureWorkspace({ 'nx.json': '{}' });
  const inScope = workspace.path('packages/sources/postgres/src/x.ts');

  typescriptRuleTester().run('no-bare-spawn', rule, {
    valid: [
      // An absolute path never consults PATH.
      {
        code: `import spawn from 'nano-spawn';
const run = (args: string[], signal: AbortSignal) => spawn('/usr/bin/plutil', args, { signal });`,
        filename: inScope,
      },
      // A variable command is the caller's contract, not this rule's concern.
      {
        code: `import spawn from 'nano-spawn';
const run = (file: string, args: string[]) => spawn(file, args);`,
        filename: inScope,
      },
      // A test file is skipped.
      {
        code: `import spawn from 'nano-spawn';
await spawn('docker', ['ps']);`,
        filename: workspace.path('packages/sources/postgres/src/x.test.ts'),
      },
      // A JavaScript test file is a test file too.
      {
        code: `import spawn from 'nano-spawn';
await spawn('docker', ['ps']);`,
        filename: workspace.path('packages/sources/postgres/src/x.spec.mjs'),
      },
      // A user-defined function named spawn is not a subprocess.
      {
        code: `const spawn = (name: string) => name;
spawn('docker');`,
        filename: inScope,
      },
    ],
    invalid: [
      // Docker discovery dead in every packaged build: launchd's PATH has no
      // docker.
      {
        code: `import spawn from 'nano-spawn';
const runDockerCommand = (args: readonly string[], signal: AbortSignal) =>
  spawn('docker', [...args], { signal });`,
        filename: inScope,
        errors: [{ messageId: 'noBareSpawn', data: { command: 'docker' } }],
      },
      // `npx` is a PATH lookup too.
      {
        code: `import { execFile } from 'node:child_process';
execFile('npx', ['prisma', 'migrate', 'deploy']);`,
        filename: workspace.path('apps/desktop/src/main/x.ts'),
        errors: [{ messageId: 'noBareSpawn', data: { command: 'npx' } }],
      },
      // exec-style shell strings: the first token is the PATH-resolved binary.
      {
        code: `import * as cp from 'node:child_process';
cp.execSync('docker ps --quiet');`,
        filename: inScope,
        errors: [{ messageId: 'noBareSpawn', data: { command: 'docker' } }],
      },
      // Renaming the import must not evade the rule.
      {
        code: `import { spawn as launch } from 'child_process';
launch(\`docker\`, ['ps']);`,
        filename: inScope,
        errors: [{ messageId: 'noBareSpawn', data: { command: 'docker' } }],
      },
    ],
  });
});

test('a host config that scopes no-bare-spawn with roots is refused: a host scopes packaged-app with the files of the block that extends it', () => {
  // Arrange
  const config: Linter.Config = {
    plugins: { zukhruf: { rules: { 'no-bare-spawn': rule } } },
    rules: {
      'zukhruf/no-bare-spawn': ['error', { roots: ['apps/desktop/src'] }],
    },
  };

  // Act + Assert
  assert.throws(
    () => new Linter().verify('export {};', config),
    /"zukhruf\/no-bare-spawn":\s+Value \[\{"roots":\["apps\/desktop\/src"\]\}\] should NOT have more than 0 items/,
  );
});
