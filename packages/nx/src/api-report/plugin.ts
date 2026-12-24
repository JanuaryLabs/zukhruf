import { readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';

import {
  type CreateNodes,
  type TargetConfiguration,
  createNodesFromFiles,
  normalizePath,
  readJsonFile,
} from '@nx/devkit';
import * as ts from 'typescript';

import { workspaceInput } from '../inputs/workspace-input.ts';
import { projectRootFiles } from '../project-roots.ts';
import { type Manifest, typesEntries } from './exports.ts';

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
        const command = `node "${normalizePath(relative(projectRoot, run))}" --temp-folder="${normalizePath(relative(projectRoot, tempFolder))}"`;
        const runOptions = { command, cwd: '{projectRoot}' };
        const check: TargetConfiguration = {
          executor: 'nx:run-commands',
          options: runOptions,
          cache: true,
          inputs: [
            '{projectRoot}/package.json',
            '{projectRoot}/etc/*.api.md',
            { dependentTasksOutputFiles: '**/*.d.{ts,mts,cts}' },
            ...libInputs(context.workspaceRoot, projectRoot),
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

// A project root with no package.json, such as a project.json root of an
// app, publishes nothing.
function manifest(projectRoot: string): Manifest {
  try {
    return readJsonFile<Manifest>(join(projectRoot, 'package.json'));
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

// The runner takes the lib of the project's tsconfig.lib.json with its
// `extends`, and Nx has no input that follows `extends`, so each file of the
// chain is an input, as @nx/js/typescript lists them for a build. A file of
// the workspace is hashed by its path and an installed one is keyed by its
// package's lockfile entry; Nx hashes no file outside the workspace (#7054).
function libInputs(
  workspaceRoot: string,
  projectRoot: string,
): NonNullable<TargetConfiguration['inputs']> {
  const path = join(projectRoot, 'tsconfig.lib.json');
  const own = '{projectRoot}/tsconfig.lib.json';
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    // A missing file is still an input, so adding it runs the check again.
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return [own];
    }
    throw error;
  }
  const source = ts.readJsonConfigFile(path, () => text);
  ts.parseJsonSourceFileConfigFileContent(
    source,
    ts.sys,
    projectRoot,
    undefined,
    path,
  );
  const files: string[] = [];
  const packages: string[] = [];
  for (const file of source.extendedSourceFiles ?? []) {
    const located = workspaceInput(workspaceRoot, realpathSync(file));
    if (located.kind === 'source') {
      files.push(located.input);
    } else if (located.kind === 'installed') {
      const [scope = '', name = ''] = normalizePath(file)
        .replace(/^.*\/node_modules\//s, '')
        .split('/');
      packages.push(scope.startsWith('@') ? `${scope}/${name}` : scope);
    }
  }
  return [
    own,
    ...files,
    ...(packages.length > 0 ? [{ externalDependencies: packages }] : []),
  ];
}

// In a workspace that holds this package as its own source, as zukhruf does,
// the runner's files are files of the workspace. Installed from npm, the
// lockfile entries of @zukhruf/nx and API Extractor key them.
function runnerInputs(
  workspaceRoot: string,
): NonNullable<TargetConfiguration['inputs']> {
  if (workspaceInput(workspaceRoot, import.meta.dirname).kind !== 'source') {
    return [
      { externalDependencies: ['@zukhruf/nx', '@microsoft/api-extractor'] },
    ];
  }
  return [
    ...runnerFiles.flatMap((file) => {
      const located = workspaceInput(workspaceRoot, file);
      return located.kind === 'source' ? [located.input] : [];
    }),
    { externalDependencies: ['@microsoft/api-extractor'] },
  ];
}
