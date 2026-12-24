import { symlink } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  type GeneratorCallback,
  type Tree,
  formatFiles,
  installPackagesTask,
  runTasksInSerial,
  writeJson,
} from '@nx/devkit';

import { addLines } from '../add-lines.ts';
import { workspaceScope } from '../workspace-scope.ts';
import { allowAgentsToPush } from './agents-may-push.ts';
import {
  agents,
  claude,
  editorconfig,
  eslintConfig,
  gitattributes,
  gitignore,
  hooks,
  hooksProjectJson,
  hooksTsconfig,
  npmrc,
  nvmrc,
  prettierignore,
  prettierrc,
  tsconfigBase,
  tsconfigSolution,
  vscodeExtensions,
  vscodeSettings,
} from './files.ts';
import { type LicenseOptions, writeLicense } from './license.ts';
import { mergeNxJson } from './nx-json.ts';
import { writeRepository } from './repository.ts';
import { mergeRootPackageJson } from './root-package-json.ts';

export type InitOptions = {
  /** Claude Code may commit and push without asking (ADR 0029). */
  agentsMayPush?: boolean;
  /** The GitHub URL of the repo, for the root package.json `repository` (ADR 0032). */
  repository?: string;
} & (LicenseOptions | { license?: undefined; copyrightHolder?: undefined });

/** Writes a file only when it is missing. Returns whether it wrote. */
function create(tree: Tree, path: string, content: string | object): boolean {
  if (tree.exists(path)) return false;
  if (typeof content === 'string') {
    tree.write(path, content);
  } else {
    writeJson(tree, path, content);
  }
  return true;
}

/**
 * Adds the root files of the monorepo standard to an Nx workspace. It creates
 * a missing file, adds missing lines and merges keys, and never deletes. A
 * second run changes nothing. `nx add @zukhruf/nx` runs it.
 */
export default async function initGenerator(
  tree: Tree,
  options: InitOptions = {},
): Promise<GeneratorCallback> {
  const scope = workspaceScope(tree);

  mergeRootPackageJson(tree);
  // The schema cannot ask for both or neither, so a command line can give one.
  const {
    license,
    copyrightHolder,
  }: {
    license?: LicenseOptions['license'] | undefined;
    copyrightHolder?: string | undefined;
  } = options;
  if (license !== undefined || copyrightHolder !== undefined) {
    if (license === undefined || copyrightHolder === undefined) {
      throw new Error(
        'init writes a LICENSE only with both --license and --copyrightHolder. Run it again with both.',
      );
    }
    writeLicense(tree, { license, copyrightHolder }, globalThis);
  }
  if (options.repository !== undefined) {
    writeRepository(tree, options.repository);
  }
  mergeNxJson(tree);
  create(tree, 'tsconfig.base.json', tsconfigBase);
  create(tree, 'tsconfig.json', tsconfigSolution);
  addLines(tree, '.npmrc', npmrc);
  create(tree, '.nvmrc', nvmrc);
  create(tree, '.gitattributes', gitattributes);
  create(tree, '.editorconfig', editorconfig);
  addLines(tree, '.gitignore', gitignore);
  create(tree, '.prettierrc', prettierrc(scope));
  addLines(tree, '.prettierignore', prettierignore);
  create(tree, 'eslint.config.mjs', eslintConfig);
  const newHooks = Object.entries(hooks)
    .filter(([path, content]) => create(tree, path, content))
    .map(([path]) => path);
  create(tree, '.husky/project.json', hooksProjectJson);
  create(tree, '.husky/tsconfig.json', hooksTsconfig);
  create(tree, '.vscode/settings.json', vscodeSettings);
  create(tree, '.vscode/extensions.json', vscodeExtensions);
  create(tree, 'AGENTS.md', agents);
  create(tree, 'CLAUDE.md', claude);
  if (options.agentsMayPush === true) allowAgentsToPush(tree);

  await formatFiles(tree);
  // formatFiles writes each file again with no mode, so the mode comes after it.
  for (const path of newHooks) {
    tree.changePermissions(path, '755');
  }

  return runTasksInSerial(
    () => installPackagesTask(tree),
    () => linkHooks(tree.root),
  );
}

/**
 * Git runs `.husky/pre-commit`, so it is a link to `pre-commit.ts`. The Tree
 * has no links, so this writes each missing link after Nx writes the files.
 */
async function linkHooks(root: string): Promise<void> {
  for (const path of Object.keys(hooks)) {
    try {
      await symlink(basename(path), join(root, path.replace(/\.ts$/, '')));
    } catch (error) {
      if (!(
        Error.isError(error) &&
        'code' in error &&
        error.code === 'EEXIST'
      )) {
        throw error;
      }
    }
  }
}
