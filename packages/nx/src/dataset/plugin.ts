import { dirname, extname, join, relative } from 'node:path';

import {
  type CreateNodes,
  type TargetConfiguration,
  createNodesFromFiles,
  normalizePath,
  readJsonFile,
} from '@nx/devkit';

import { scriptInputs } from '../inputs/workspace-input.ts';
import { projectRootFiles } from '../project-roots.ts';

const tag = 'type:dataset';

// The script of the dataset target ships in `scripts/` beside this file: `.ts`
// in the source that zukhruf runs, `.js` in the build that npm installs. Only
// the script imports @zukhruf/hugging-face: Nx loads this module while it
// builds the graph, before any build (ADR 0037).
const check = join(
  import.meta.dirname,
  'scripts',
  `check${extname(import.meta.filename)}`,
);
const node =
  extname(check) === '.ts' ? 'node --conditions=@zukhruf/source' : 'node';

/**
 * Gives the `dataset` target to each project tagged `type:dataset` (ADR
 * 0037). It checks the project folder against its Hugging Face card with
 * `DatasetRepository` of `@zukhruf/hugging-face`, prints each problem and fails
 * when there is one.
 */
export const createNodes: CreateNodes = [
  '{package.json,**/package.json,project.json,**/project.json}',
  (configFiles, options, context) => {
    const runner = scriptInputs(context.workspaceRoot, [check]);
    return createNodesFromFiles(
      (file) => {
        const root = dirname(file);
        const projectRoot = join(context.workspaceRoot, root);
        if (!tags(projectRoot).includes(tag)) {
          return {};
        }
        const dataset: TargetConfiguration = {
          executor: 'nx:run-commands',
          options: {
            command: `${node} "${normalizePath(relative(projectRoot, check))}"`,
            cwd: '{projectRoot}',
          },
          cache: true,
          inputs: ['default', ...runner],
          outputs: [],
        };
        return { projects: { [root]: { targets: { dataset } } } };
      },
      projectRootFiles(configFiles, context.workspaceRoot),
      options,
      context,
    );
  },
];

// Nx merges the tags of a root's project.json and of its package.json's `nx`
// field, so both files are read; a root has one or both.
function tags(projectRoot: string): string[] {
  const projectJson = readManifest(join(projectRoot, 'project.json'));
  const packageJson = readManifest(join(projectRoot, 'package.json'));
  return [...(projectJson?.tags ?? []), ...(packageJson?.nx?.tags ?? [])];
}

/** A `project.json` has its tags at the top, and a `package.json` in `nx`. */
interface Tagged {
  tags?: string[];
  nx?: { tags?: string[] };
}

function readManifest(path: string): Tagged | undefined {
  try {
    return readJsonFile<Tagged>(path);
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
