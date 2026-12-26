import type { Rule } from 'eslint';

import { inIsland } from '../island/island-scope.ts';
import { isRecord, stringsAt } from '../unknown-values.ts';
import {
  type ManifestPolicyOptions,
  manifestPolicy,
} from './manifest-policy.ts';
import { projectManifestCheck } from './project-manifest-check.ts';

const FLAGS = [
  'checkMissingDependencies',
  'checkObsoleteDependencies',
  'checkVersionMismatches',
] as const;

/**
 * The repo's options, as the schema let them through. A flag the repo left
 * out stays out: an `undefined` would let Nx's own default (obsolete checks
 * on) replace the policy's.
 */
function optionsOf(value: unknown): ManifestPolicyOptions {
  if (!isRecord(value)) return {};
  const options: ManifestPolicyOptions = {};
  if ('buildTargets' in value) {
    options.buildTargets = stringsAt(value, 'buildTargets');
  }
  for (const flag of FLAGS) {
    const set = value[flag];
    if (typeof set === 'boolean') options[flag] = set;
  }
  return options;
}

const check = projectManifestCheck(
  [
    {
      type: 'object',
      properties: {
        buildTargets: { type: 'array', items: { type: 'string' } },
        ...Object.fromEntries(FLAGS.map((flag) => [flag, { type: 'boolean' }])),
      },
      additionalProperties: false,
    },
  ],
  (graph, project, options, fileMap) =>
    manifestPolicy(graph, project, optionsOf(options), fileMap),
);

/**
 * The check of each project's manifest, with the options that the project's
 * shape needs. Flat config gives a rule one set of options per file pattern,
 * and a pattern cannot tell a bundled app from an unbundled one, so the rule
 * decides per linted manifest. Islands are left to `island/dependency-checks`,
 * so a finding is never reported twice.
 */
const rule: Rule.RuleModule = {
  ...check,
  create: (context) => (inIsland(context) ? {} : check.create(context)),
};

export default rule;
