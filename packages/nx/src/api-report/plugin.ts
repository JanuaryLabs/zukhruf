import { readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';

import {
  type CreateNodes,
  type TargetConfiguration,
  createNodesFromFiles,
} from '@nx/devkit';

import { projectRootFiles } from '../project-roots.ts';
import { typesEntries } from './exports.ts';

// The script of the targets ships beside this file: `.ts` in the source that
// zukhruf runs, `.js` in the build that npm installs.
const run = join(import.meta.dirname, `run${extname(import.meta.filename)}`);
const runnerFiles = [run, join(import.meta.dirname, `exports${extname(run)}`)];

/**
 * Gives `api-report` (checks, cached) and `api-report:update` (writes) to each
 * project whose package.json is published and has an `exports` entry with a
 * `types` declaration file (ADR 0034). Both run API Extractor on each such
 * entry of the build output; the reports are `etc/*.api.md` in the project.
 */
export const createNodes: CreateNodes = [
  '{package.json,**/package.json,project.json,**/project.json}',
  (configFiles, options, context) => {
    const roots = projectRootFiles(configFiles, context.workspaceRoot)
      .map((file) => dirname(file))
      .filter((root) => root !== '.');
    const runner = runnerInputs(context.workspaceRoot);
    return createNodesFromFiles(
      (root) => {
        const projectRoot = join(context.workspaceRoot, root);
        if (typesEntries(manifest(projectRoot)).length === 0) {
          return {};
        }
        // Outside every project, so it is no input and no file of a commit,
        // as the failed-first state of the test target (ADR 0027).
        const tempFolder = join(
          context.workspaceRoot,
          'node_modules/.cache/@zukhruf/nx/api-report',
          root,
        );
        const command = `node "${posix(relative(projectRoot, run))}" --temp-folder="${posix(relative(projectRoot, tempFolder))}"`;
        const runOptions = { command, cwd: '{projectRoot}' };
        const check: TargetConfiguration = {
          executor: 'nx:run-commands',
          options: runOptions,
          cache: true,
          inputs: [
            '{projectRoot}/package.json',
            '{projectRoot}/etc/*.api.md',
            { dependentTasksOutputFiles: '**/*.d.{ts,mts,cts}' },
            ...runner,
          ],
          outputs: [],
          dependsOn: ['build'],
        };
        const update: TargetConfiguration = {
          executor: 'nx:run-commands',
          options: { ...runOptions, command: `${command} --update` },
          cache: false,
          dependsOn: ['build'],
        };
        return {
          projects: {
            [root]: {
              targets: { 'api-report': check, 'api-report:update': update },
            },
          },
        };
      },
      roots,
      options,
      context,
    );
  },
];

const posix = (path: string) => path.split(sep).join('/');

// A project root with no package.json, such as a project.json root of an
// app, publishes nothing.
function manifest(projectRoot: string) {
  try {
    return JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

// In a workspace that holds this package as its own source, as zukhruf does,
// the runner's files are files of the workspace. Installed from npm, the
// lockfile entries of @zukhruf/nx and API Extractor key them.
function runnerInputs(
  workspaceRoot: string,
): NonNullable<TargetConfiguration['inputs']> {
  const folder = relative(workspaceRoot, import.meta.dirname);
  if (
    folder.startsWith('..') ||
    isAbsolute(folder) ||
    folder.split(sep).includes('node_modules')
  ) {
    return [
      { externalDependencies: ['@zukhruf/nx', '@microsoft/api-extractor'] },
    ];
  }
  return [
    ...runnerFiles.map(
      (file) => `{workspaceRoot}/${posix(relative(workspaceRoot, file))}`,
    ),
    { externalDependencies: ['@microsoft/api-extractor'] },
  ];
}
