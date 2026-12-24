import assert from 'node:assert/strict';
import { matchesGlob } from 'node:path';
import { test } from 'node:test';

import { dependencyPolicy } from './dependency-policy.ts';
import { islandConstraint } from './island-constraint.ts';
import { moduleBoundaries } from './module-boundaries.ts';

test('dependencyPolicy is the full policy: test files ignored, shipped code checked, obsolete dependencies not checked', () => {
  const policy = dependencyPolicy();

  assert.equal(policy.checkObsoleteDependencies, false);
  assert.equal(policy.includeTransitiveDependencies, false);
  const ignored = (path: string) =>
    policy.ignoredFiles.some((glob) =>
      matchesGlob(path, glob.replace('{projectRoot}', 'libs/greet')),
    );
  const testFiles = [
    'ts',
    'tsx',
    'cts',
    'mts',
    'js',
    'jsx',
    'cjs',
    'mjs',
  ].flatMap((extension) => [
    `libs/greet/src/deep/x.test.${extension}`,
    `libs/greet/src/deep/x.spec.${extension}`,
  ]);
  const shipped = ['libs/greet/src/x.ts', 'libs/greet/src/x.mjs'];
  assert.deepEqual([...testFiles, ...shipped].filter(ignored), testFiles);
});

test('dependencyPolicy ignores a build script at the project root, which never ships, and still checks a build.ts in the source', () => {
  const policy = dependencyPolicy();

  const ignored = (path: string) =>
    policy.ignoredFiles.some((glob) =>
      matchesGlob(path, glob.replace('{projectRoot}', 'libs/greet')),
    );
  const buildScripts = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(
    (extension) => `libs/greet/build.${extension}`,
  );
  const shipped = ['libs/greet/src/build.ts', 'libs/greet/scripts/build.mjs'];
  assert.deepEqual([...buildScripts, ...shipped].filter(ignored), buildScripts);
});

test('dependencyPolicy ignores the build context of an image, which declares its own dependencies, and still checks the code beside it', () => {
  const policy = dependencyPolicy();

  const ignored = (path: string) =>
    policy.ignoredFiles.some((glob) =>
      matchesGlob(path, glob.replace('{projectRoot}', 'libs/greet')),
    );
  const context = [
    'libs/greet/src/oidc/issuer.image/host.mjs',
    'libs/greet/src/oidc/issuer.image/Dockerfile',
    'libs/greet/issuer.image/lib/claims.ts',
  ];
  const shipped = [
    'libs/greet/src/oidc/issuer.ts',
    'libs/greet/src/image/build.ts',
    'libs/greet/src/oidc/issuer.image.ts',
  ];
  assert.deepEqual([...context, ...shipped].filter(ignored), context);
});

test('dependencyPolicy lets a project change a switch it names', () => {
  const policy = dependencyPolicy({ includeTransitiveDependencies: true });

  assert.equal(policy.includeTransitiveDependencies, true);
  assert.equal(policy.checkMissingDependencies, true);
});

test('dependencyPolicy passes no key that it does not name: files or dependencies to ignore from a JS config reach no rule', () => {
  // Arrange: a .mjs config is not type-checked, so it can pass any key.
  const fromJs: unknown = Reflect.apply(dependencyPolicy, undefined, [
    { ignoredDependencies: ['electron'], ignoredFiles: ['{projectRoot}/x.ts'] },
  ]);

  // Act + Assert
  assert.deepEqual(fromJs, dependencyPolicy());
});

test('moduleBoundaries keeps the shared allow entry and constraint beside the repo’s own', () => {
  const options = moduleBoundaries({
    allow: ['@workspace/legacy'],
    depConstraints: [islandConstraint(['hono'])],
  });

  assert.equal(options.enforceBuildableLibDependency, true);
  assert.equal(options.allow.length, 2);
  assert.ok(options.allow.includes('@workspace/legacy'));
  assert.deepEqual(options.depConstraints, [
    { sourceTag: '*', onlyDependOnLibsWithTags: ['*'] },
    {
      sourceTag: 'layer:island',
      onlyDependOnLibsWithTags: ['layer:island'],
      bannedExternalImports: ['hono'],
    },
  ]);
});
