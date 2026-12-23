import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

/** Lints `libs/greet/package.json`, a private project below the workspace root, with `manifest/recommended`. */
async function lintManifest(manifest: Record<string, unknown>) {
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'package.json': JSON.stringify({ name: 'fx', private: true }),
    'eslint.config.mjs': fixtureConfig(`{
      plugins: { manifest },
      extends: ['manifest/recommended'],
    }`),
    'libs/greet/package.json': JSON.stringify({
      name: '@fx/greet',
      version: '0.0.0',
      private: true,
      ...manifest,
    }),
  });
  return await lint(workspace.root, ['libs/greet/package.json']);
}

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-typescript-runner', () => {
  test('tsx and each runner that Node type stripping replaces in devDependencies are reported', async () => {
    // Act
    const findings = await lintManifest({
      devDependencies: {
        tsx: '^4.23.16',
        'ts-node': '^10.9.2',
        'ts-node-dev': '^2.0.0',
        esno: '^4.8.0',
        'esbuild-register': '^3.6.0',
        '@esbuild-kit/esm-loader': '^2.6.5',
        '@esbuild-kit/cjs-loader': '^2.4.4',
        '@swc-node/register': '^1.12.1',
        '@swc/register': '^0.1.10',
      },
    });

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId, message }) => [
        ruleId,
        /lists (\S+), a runner/.exec(message)?.[1],
      ]),
      [
        ['manifest/no-typescript-runner', 'tsx'],
        ['manifest/no-typescript-runner', 'ts-node'],
        ['manifest/no-typescript-runner', 'ts-node-dev'],
        ['manifest/no-typescript-runner', 'esno'],
        ['manifest/no-typescript-runner', 'esbuild-register'],
        ['manifest/no-typescript-runner', '@esbuild-kit/esm-loader'],
        ['manifest/no-typescript-runner', '@esbuild-kit/cjs-loader'],
        ['manifest/no-typescript-runner', '@swc-node/register'],
        ['manifest/no-typescript-runner', '@swc/register'],
      ],
    );
    assert.match(
      findings[0]?.message ?? '',
      /^devDependencies lists tsx,.*Node runs TypeScript itself by type stripping/,
    );
  });

  test('a runner in dependencies, optionalDependencies or peerDependencies is reported with its section', async () => {
    // Act
    const findings = await lintManifest({
      dependencies: { tsx: '^4.23.16' },
      optionalDependencies: { 'ts-node': '^10.9.2' },
      peerDependencies: { '@swc-node/register': '>=1' },
    });

    // Assert
    assert.deepEqual(
      findings.map(({ message }) => /^(\S+ lists \S+),/.exec(message)?.[1]),
      [
        'dependencies lists tsx',
        'optionalDependencies lists ts-node',
        'peerDependencies lists @swc-node/register',
      ],
    );
  });

  test('typescript, jiti, sucrase, @swc/core and a package whose name only starts like a runner are not reported', async () => {
    // Act
    const findings = await lintManifest({
      devDependencies: {
        typescript: '^6.0.0',
        jiti: '^2.7.0',
        sucrase: '^3.35.1',
        '@swc/core': '^1.15.0',
        'tsx-dom': '^3.0.0',
        'ts-pattern': '^5.0.0',
      },
    });

    // Assert
    assert.deepEqual(findings, []);
  });
});
