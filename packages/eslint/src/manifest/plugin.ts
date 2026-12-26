import type { RulesConfig } from '@eslint/core';
import type { ESLint, Linter } from 'eslint';
import packageJson from 'eslint-plugin-package-json';
import * as jsonc from 'jsonc-eslint-parser';

import { PACKAGE_JSON } from '../files.ts';
import type { Namespace } from '../presets.ts';
import dependencyChecks from './dependency-checks.ts';
import noGlobstarWorkspace from './no-globstar-workspace.ts';
import noGrabBagPackage from './no-grab-bag-package.ts';
import noOpentelemetryApiOverride from './no-opentelemetry-api-override.ts';
import noOtherTestRunner from './no-other-test-runner.ts';
import noRootScript from './no-root-script.ts';
import noTruncatedDescription from './no-truncated-description.ts';
import noTypescriptRunner from './no-typescript-runner.ts';
import nxFamilyPinned from './nx-family-pinned.ts';
import requireRepositoryDirectory from './require-repository-directory.ts';

const configs: Record<string, Linter.Config<RulesConfig>[]> = {};

/**
 * Manifests: every project's package.json declares the npm packages its
 * shipped code needs. How many depends on the project's shape: a bundled app
 * declares the whole closure its workspace imports pull in, an unbundled
 * project only its own imports. Islands are checked by
 * `island/dependency-checks`. A manifest that npm can publish keeps its
 * description inside what the npm registry stores, and names the
 * `repository` that npm provenance checks. Only the workspace root
 * installs the nx family, at one exact version, and runs no npm script but
 * `prepare`. A `workspaces` glob has no `**`. A workspace package is named
 * for the one concept it holds, never core, shared, utils or another
 * grab-bag. No manifest installs a test runner other than node:test and
 * Vitest, or a runner of TypeScript source, which Node's type stripping
 * replaces. `@opentelemetry/api` has a caret range and no `overrides` entry.
 */
const plugin = {
  meta: {
    name: '@zukhruf/eslint/nx/manifest',
    namespace: 'manifest' satisfies Namespace,
  },
  rules: {
    'dependency-checks': dependencyChecks,
    'no-globstar-workspace': noGlobstarWorkspace,
    'no-grab-bag-package': noGrabBagPackage,
    'no-opentelemetry-api-override': noOpentelemetryApiOverride,
    'no-other-test-runner': noOtherTestRunner,
    'no-root-script': noRootScript,
    'no-truncated-description': noTruncatedDescription,
    'no-typescript-runner': noTypescriptRunner,
    'nx-family-pinned': nxFamilyPinned,
    'require-repository-directory': requireRepositoryDirectory,
  },
  configs,
} satisfies ESLint.Plugin;

configs['recommended'] = [
  {
    name: 'manifest/recommended/plugins',
    plugins: { manifest: plugin, 'package-json': packageJson },
  },
  {
    name: 'manifest/recommended',
    files: PACKAGE_JSON,
    languageOptions: { parser: jsonc },
    rules: {
      'manifest/dependency-checks': 'error',
      'manifest/no-globstar-workspace': 'error',
      'manifest/no-grab-bag-package': 'error',
      'manifest/no-opentelemetry-api-override': 'error',
      'manifest/no-other-test-runner': 'error',
      'manifest/no-root-script': 'error',
      'manifest/no-truncated-description': 'error',
      'manifest/no-typescript-runner': 'error',
      'manifest/nx-family-pinned': 'error',
      'manifest/require-repository-directory': 'error',
      // npm provenance refuses a publish whose repository.url does not match
      // the GitHub repository of the workflow. The option is set, so a host's
      // settings.packageJson.enforceForPrivate does not make a private
      // manifest, which npm does not publish, name a repository.
      'package-json/require-repository': ['error', { ignorePrivate: true }],
      'package-json/restrict-dependency-ranges': [
        'error',
        {
          forPackages: ['^@opentelemetry/api$'],
          forDependencyTypes: [
            'dependencies',
            'devDependencies',
            'optionalDependencies',
          ],
          rangeType: 'caret',
        },
      ],
      'package-json/valid-repository': 'error',
      'package-json/valid-repository-directory': 'error',
    },
  },
];

export default plugin;
