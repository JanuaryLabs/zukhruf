import type { Tree } from '@nx/devkit';

import { validationWithoutNull } from './written-before-null-check.ts';

const variablesPath = 'infra/src/environments/production/variables.tf';

const condition = '!contains(["", "null"], var.ghcr_pull_token)';

// Frozen: a later change of variablesTf must not change what this migration writes.
const validation = `  # Unlike the other secrets, deploy.yml gives this one through toJSON(), which renders an unset secret as null.
  validation {
    condition     = ${condition}
    error_message = "The GHCR pull token is not set: set the GHCR_PULL_TOKEN secret."
  }
`;

/** #11816: a plan refuses the text null, which deploy.yml gives for a GHCR_PULL_TOKEN that is not set. */
export default function refuseNullSecrets(tree: Tree): { nextSteps: string[] } {
  const variables = tree.read(variablesPath, 'utf-8');
  if (
    variables === null ||
    !/^variable "ghcr_pull_token"/m.test(variables) ||
    variables.includes(condition)
  ) {
    return { nextSteps: [] };
  }
  if (!variables.includes(validationWithoutNull)) {
    return {
      nextSteps: [
        `refuse-null-secrets: the validation of ghcr_pull_token in ${variablesPath} is not as dokploy wrote it, so it stays. deploy.yml gives the text null for a GHCR_PULL_TOKEN that is not set, and a check that accepts it lets the deploy fail at the image pull. By hand, unless yours refuses it already: add a validation with condition = ${condition}`,
      ],
    };
  }
  tree.write(
    variablesPath,
    variables.replace(validationWithoutNull, () => validation),
  );
  return { nextSteps: [] };
}
