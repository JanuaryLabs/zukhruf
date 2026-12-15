import * as yaml from 'yaml-eslint-parser';

import { type Concept, enable } from '../concept.ts';
import { GITHUB_ACTIONS } from '../files.ts';
import noManualWorkspaceInstall from './no-manual-workspace-install.ts';
import noNxParallelCap from './no-nx-parallel-cap.ts';

const rules = {
  'no-manual-workspace-install': noManualWorkspaceInstall,
  'no-nx-parallel-cap': noNxParallelCap,
};

/** GitHub Actions workflows and actions: how a job sets up the workspace and how many tasks Nx runs. */
export const githubActions: Concept = {
  name: 'github-actions',
  applies: 'everywhere',
  rules,
  config: (plugins) => [
    { name: 'zukhruf/github-actions/plugins', plugins },
    {
      name: 'zukhruf/github-actions',
      files: GITHUB_ACTIONS,
      languageOptions: { parser: yaml },
      rules: enable(rules),
    },
  ],
};
