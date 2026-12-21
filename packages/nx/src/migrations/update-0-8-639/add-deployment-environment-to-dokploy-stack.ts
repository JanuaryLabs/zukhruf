import { type Tree, joinPathFragments } from '@nx/devkit';

import {
  deploymentEnvironmentStackEnv,
  envMarker,
  infraRoot,
} from '../../generators/dokploy/files.ts';

const name = 'add-deployment-environment-to-dokploy-stack';

/**
 * #6701: node-app's env.ts requires DEPLOYMENT_ENVIRONMENT, so a deployed
 * backend exits at boot without it. The main.tf that the dokploy generator
 * wrote gets the lines the generator writes now above the marker of the env
 * map of module "stack". A main.tf that sets DEPLOYMENT_ENVIRONMENT keeps its
 * value, and one without the marker is left as it is, with a next step.
 */
export default function addDeploymentEnvironmentToDokployStack(tree: Tree): {
  nextSteps: string[];
} {
  const path = joinPathFragments(
    infraRoot,
    'src/environments/production/main.tf',
  );
  const content = tree.read(path, 'utf-8');
  if (content === null || /^\s+DEPLOYMENT_ENVIRONMENT\s*=/m.test(content)) {
    return { nextSteps: [] };
  }
  const lines = content.split('\n');
  const markerAt = lines.findIndex((line) => line.trim() === envMarker);
  if (markerAt === -1) {
    return {
      nextSteps: [
        `${name}: ${path} has no "${envMarker}" line, so it got no DEPLOYMENT_ENVIRONMENT. Add DEPLOYMENT_ENVIRONMENT = "production" to the env map of module "stack": the backend's env.ts requires it (#6701 of @zukhruf/nx).`,
      ],
    };
  }
  const marker = lines[markerAt] ?? '';
  const indent = marker.slice(0, marker.length - marker.trimStart().length);
  lines.splice(
    markerAt,
    0,
    ...deploymentEnvironmentStackEnv.map((entry) => `${indent}${entry}`),
  );
  tree.write(path, lines.join('\n'));
  return { nextSteps: [] };
}
