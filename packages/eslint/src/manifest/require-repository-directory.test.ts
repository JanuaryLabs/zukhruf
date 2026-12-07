import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const URL = 'https://github.com/fx/fx';

/** Lints `file` of a workspace whose root package.json is `root` and whose `libs/greet/package.json` is `greet`, with `manifest/recommended`. */
async function lintWorkspace(
  file: 'package.json' | 'libs/greet/package.json',
  root: Record<string, unknown>,
  greet: Record<string, unknown>,
) {
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'package.json': JSON.stringify({ name: 'fx', ...root }),
    'eslint.config.mjs': fixtureConfig(`{
      plugins: { manifest },
      extends: ['manifest/recommended'],
    }`),
    'libs/greet/package.json': JSON.stringify({
      name: '@fx/greet',
      version: '0.0.0',
      ...greet,
    }),
  });
  return await lint(workspace.root, [file]);
}

/** Lints `libs/greet/package.json`, a project below the workspace root, with `manifest/recommended`. */
async function lintManifest(manifest: Record<string, unknown>) {
  return lintWorkspace('libs/greet/package.json', { private: true }, manifest);
}

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('manifest/recommended repository', () => {
  void test.each(
    [
      {
        label: 'with no repository',
        manifest: {},
        ruleIds: ['package-json/require-repository'],
      },
      {
        label: 'whose repository url is empty',
        manifest: {
          repository: { type: 'git', url: '', directory: 'libs/greet' },
        },
        ruleIds: ['package-json/valid-repository'],
      },
      {
        label: 'whose repository has no url',
        manifest: { repository: { type: 'git', directory: 'libs/greet' } },
        ruleIds: ['package-json/valid-repository'],
      },
      {
        label: 'whose repository has no directory',
        manifest: { repository: { type: 'git', url: URL } },
        ruleIds: ['manifest/require-repository-directory'],
      },
      {
        label: 'whose repository directory names another folder',
        manifest: {
          repository: { type: 'git', url: URL, directory: 'libs/other' },
        },
        ruleIds: ['package-json/valid-repository-directory'],
      },
      {
        label: 'whose repository names a url and its own folder',
        manifest: {
          repository: { type: 'git', url: URL, directory: 'libs/greet' },
        },
        ruleIds: [],
      },
      {
        label: 'that is private and has no repository',
        manifest: { private: true },
        ruleIds: [],
      },
    ],
    ({ label, manifest, ruleIds }) =>
      test(`a published manifest below the workspace root ${label} gets ${ruleIds.join(', ') || 'no finding'}`, async () => {
        // Act
        const findings = await lintManifest(manifest);

        // Assert
        assert.deepEqual(
          findings.map(({ ruleId }) => ruleId),
          ruleIds,
        );
      }),
  );

  test('the finding of a missing directory names the folder that the directory names', async () => {
    // Act
    const findings = await lintManifest({
      repository: { type: 'git', url: URL },
    });

    // Assert
    assert.match(
      findings[0]?.message ?? '',
      /this package\.json is in "libs\/greet" of the workspace\. Write it as \{"type": "git", "url": "https:\/\/github\.com\/<owner>\/<repo>", "directory": "libs\/greet"\}/,
    );
  });

  test('a published manifest below the workspace root whose repository is shorthand is reported, because a string names no directory', async () => {
    // Act
    const findings = await lintManifest({ repository: 'github:fx/fx' });

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      ['manifest/require-repository-directory'],
    );
  });

  void test.each(
    [
      { label: 'no name', manifest: { name: undefined } },
      { label: 'no version', manifest: { version: undefined } },
    ],
    ({ label, manifest }) =>
      test(`a manifest below the workspace root with ${label} and a repository with no directory is not reported, because npm does not publish it`, async () => {
        // Act
        const findings = await lintManifest({
          ...manifest,
          repository: { type: 'git', url: URL },
        });

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  test('a private manifest below the workspace root whose repository has no directory is not reported, because npm does not publish it', async () => {
    // Act
    const findings = await lintManifest({
      private: true,
      repository: { type: 'git', url: URL },
    });

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a published workspace root whose repository is shorthand is not reported, because the root needs no directory', async () => {
    // Act
    const findings = await lintWorkspace(
      'package.json',
      { version: '0.0.0', repository: 'github:fx/fx' },
      { private: true },
    );

    // Assert
    assert.deepEqual(findings, []);
  });

  test('a published workspace root whose repository is a url string is reported, because a string repository is npm shorthand', async () => {
    // Act
    const findings = await lintWorkspace(
      'package.json',
      { version: '0.0.0', repository: URL },
      { private: true },
    );

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      ['package-json/valid-repository'],
    );
  });
});
