import * as jsonc from 'jsonc-eslint-parser';

import { type Concept, enable } from '../concept.ts';
import { NX_JSON, PACKAGE_JSON, PROJECT_JSON } from '../files.ts';
import noDependsOnProject from './no-depends-on-project.ts';
import noDuplicateNxKey from './no-duplicate-nx-key.ts';
import noGeneratePackageJson from './no-generate-package-json.ts';
import noMissingAssetInput from './no-missing-asset-input.ts';
import noMissingCommandExecutor from './no-missing-command-executor.ts';
import noMissingDependencyBuild from './no-missing-dependency-build.ts';
import noMissingTestTimeout from './no-missing-test-timeout.ts';
import noSerialTarget from './no-serial-target.ts';
import noUnpinnedHfDownload from './no-unpinned-hf-download.ts';
import noUntaggedDataset from './no-untagged-dataset.ts';

/** Rules of a target, wherever Nx reads it: project.json or the `nx` key of package.json. */
const targetRules = {
  'no-missing-command-executor': noMissingCommandExecutor,
  'no-depends-on-project': noDependsOnProject,
  'no-generate-package-json': noGeneratePackageJson,
  'no-missing-test-timeout': noMissingTestTimeout,
  'no-serial-target': noSerialTarget,
  'no-unpinned-hf-download': noUnpinnedHfDownload,
};

/** Rules of a target default, which `nx.json` gives every matching target. */
const targetDefaultRules = {
  'no-serial-target': noSerialTarget,
  'no-unpinned-hf-download': noUnpinnedHfDownload,
};

/**
 * Rules of a project, which run on its project.json, or on its package.json
 * when the folder has no project.json. A warning until the dataset repos are
 * tagged (ADR 0025).
 */
const projectRules = {
  'no-untagged-dataset': noUntaggedDataset,
};

const rules = {
  'no-missing-asset-input': noMissingAssetInput,
  'no-missing-dependency-build': noMissingDependencyBuild,
  'no-duplicate-nx-key': noDuplicateNxKey,
  ...targetRules,
};

/**
 * Nx project configuration, in project.json, in the `nx` key of package.json
 * and in the target defaults of nx.json: target options that Nx reads without
 * complaint when they are wrong.
 */
export const nxProjectJson: Concept = {
  name: 'nx-project-json',
  applies: 'everywhere',
  rules: { ...rules, ...projectRules },
  config: (plugins) => [
    { name: 'zukhruf/nx-project-json/plugins', plugins },
    {
      name: 'zukhruf/nx-project-json',
      files: PROJECT_JSON,
      languageOptions: { parser: jsonc },
      rules: { ...enable(rules), ...enable(projectRules, 'warn') },
    },
    {
      name: 'zukhruf/nx-project-json/package-json',
      files: PACKAGE_JSON,
      languageOptions: { parser: jsonc },
      rules: { ...enable(targetRules), ...enable(projectRules, 'warn') },
    },
    {
      name: 'zukhruf/nx-project-json/nx-json',
      files: NX_JSON,
      languageOptions: { parser: jsonc },
      rules: enable(targetDefaultRules),
    },
  ],
};
