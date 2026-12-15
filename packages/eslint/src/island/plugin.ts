import nx from '@nx/eslint-plugin';
import type { ESLint, Linter } from 'eslint';
import * as jsonc from 'jsonc-eslint-parser';
import tseslint from 'typescript-eslint';

import { ruleOf } from '../authoring/rule-module.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';
import {
  BENCHMARKS,
  CONFIG_FILES,
  E2E,
  EVALS,
  PACKAGE_JSON,
  SCRIPTS,
  TESTS,
  TEST_SUPPORT,
  TYPESCRIPT,
} from '../files.ts';
import { dependencyPolicy } from '../nx-policy/dependency-policy.ts';
import { withInstalledVersions } from '../nx-policy/installed-versions.ts';
import type { Namespace } from '../presets.ts';
import { inIsland, inLibrary } from './island-scope.ts';
import jsdomVirtualConsole from './jsdom-virtual-console.ts';
import noAmbientTime from './no-ambient-time.ts';
import noConsole from './no-console.ts';
import noGenericPort from './no-generic-port.ts';
import noProcessEnv from './no-process-env.ts';
import noRuntimeDdl from './no-runtime-ddl.ts';

// Each check has its own `island/*` key, so a repo's own no-explicit-any,
// no-console or dependency-checks settings never replace it. typescript-eslint's
// and Nx's rules are reused through their plugins' public `rules` maps.
const rules = {
  'no-generic-port': scopedRule(noGenericPort, inIsland),
  'no-explicit-any': scopedRule(
    ruleOf(tseslint.plugin, 'no-explicit-any'),
    inIsland,
  ),
  'dependency-checks': scopedRule(
    withInstalledVersions(ruleOf(nx, 'dependency-checks')),
    inIsland,
  ),
  'no-process-env': scopedRule(noProcessEnv, inLibrary),
  'no-console': scopedRule(noConsole, inLibrary),
  'no-ambient-time': scopedRule(noAmbientTime, inLibrary),
  'jsdom-virtual-console': scopedRule(jsdomVirtualConsole, inLibrary),
  'no-runtime-ddl': scopedRule(noRuntimeDdl, inLibrary),
};

const configs: Record<string, Linter.Config[]> = {};

/**
 * Islands: Nx projects tagged `layer:island`, written as if published to npm.
 * An island depends only on other islands, never on a host's runtime; a port it
 * declares returns `unknown` rather than a generic; its package.json declares
 * every package its shipped code imports. Library code (every island, plus the
 * globs in `settings.island.libraries`) never reads process.env or writes to
 * console: the host reads its environment and passes values in. A module a
 * package registers with Nx as a generator, executor or migration is not
 * library code: the Nx CLI runs it as part of its own program.
 */
const plugin = {
  meta: { name: '@zukhruf/eslint/nx', namespace: 'island' satisfies Namespace },
  rules,
  configs,
} satisfies ESLint.Plugin;

const plugins = { island: plugin };

configs['recommended'] = [
  { name: 'island/recommended/plugins', plugins },
  {
    name: 'island/recommended/ports',
    files: TYPESCRIPT,
    ignores: [...TESTS, ...TEST_SUPPORT],
    rules: {
      'island/no-generic-port': 'error',
      'island/no-explicit-any': 'error',
    },
  },
  {
    name: 'island/recommended/library',
    files: TYPESCRIPT,
    // Code that is not shipped runs as a program of its own: it reads its
    // environment and the time, prints, and makes the tables it reads.
    ignores: [
      ...TESTS,
      ...TEST_SUPPORT,
      ...SCRIPTS,
      ...CONFIG_FILES,
      ...EVALS,
      ...BENCHMARKS,
      ...E2E,
    ],
    rules: {
      'island/no-process-env': 'error',
      'island/no-console': 'error',
      'island/no-ambient-time': 'error',
      'island/jsdom-virtual-console': 'error',
      'island/no-runtime-ddl': 'error',
    },
  },
  {
    name: 'island/recommended/dependencies',
    files: PACKAGE_JSON,
    languageOptions: { parser: jsonc },
    rules: { 'island/dependency-checks': ['error', dependencyPolicy()] },
  },
];

export default plugin;
