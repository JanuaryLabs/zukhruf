import { basename, dirname, extname, join, relative } from 'node:path';

import {
  type CreateNodes,
  type TargetConfiguration,
  createNodesFromFiles,
  joinPathFragments,
  normalizePath,
} from '@nx/devkit';

import { projectRootFiles } from '../project-roots.ts';
import { type Mod, modFiles, mods } from './mods.ts';

// The script of `generate` ships in `scripts/` beside this file: `.ts` in the
// source that zukhruf runs, `.js` in the build that npm installs. normalizePath
// drops the drive letter that relative() gives for a file on another drive, so
// the scripts of this package must be on the drive of the workspace, as they
// are in its node_modules.
const generateScript = join(
  import.meta.dirname,
  'scripts',
  `generate${extname(import.meta.filename)}`,
);

// Claude Code writes the types of its own version, and npm does not install
// the CLI, so its version keys each target that runs it.
const claudeVersion = { runtime: 'claude --version' };

/**
 * Gives the targets of a Claude Code mod to each project that owns one (ADR
 * 0036): `generate` writes the types that Claude Code generates for the
 * plugin, `typecheck` runs tsc on them, and `test` runs `claude plugin test`.
 * The `targetDefaults` that `init` writes make `lint`, `typecheck` and `test`
 * depend on `generate` and hash its output (ADR 0019).
 */
export const createNodes: CreateNodes = [
  // The tsconfig.json files tell a plugin's own from the one Claude Code
  // writes: Nx lists no file that is git-ignored or missing.
  `{package.json,**/package.json,project.json,**/project.json,tsconfig.json,**/tsconfig.json,${modFiles}}`,
  (files, options, context) => {
    const rootFiles = projectRootFiles(
      files.filter((file) =>
        ['package.json', 'project.json'].includes(basename(file)),
      ),
      context.workspaceRoot,
    );
    const found = mods(
      files,
      new Set(rootFiles.map((file) => dirname(file))),
      context.workspaceRoot,
    );
    for (const [plugin, ofPlugin] of Map.groupBy(found, (mod) => mod.plugin)) {
      if (ofPlugin.length > 1) {
        throw new Error(
          `@zukhruf/nx/mod: a plugin has one mods hooks file, and the plugin ${plugin} has ${ofPlugin.length}: ${ofPlugin.map((mod) => mod.hooks).join(', ')}. Claude Code does not load a plugin with two; keep the modules key in one of them.`,
        );
      }
    }
    const owned = new Map(found.map((mod) => [mod.root, mod]));
    const listed = new Set(files);
    return createNodesFromFiles(
      (file) => {
        const root = dirname(file);
        const mod = owned.get(root);
        return mod === undefined
          ? {}
          : {
              projects: {
                [root]: {
                  targets: targets(
                    mod,
                    normalizePath(
                      relative(
                        join(context.workspaceRoot, root),
                        generateScript,
                      ),
                    ),
                    !listed.has(joinPathFragments(mod.plugin, 'tsconfig.json')),
                  ),
                },
              },
            };
      },
      rootFiles,
      options,
      context,
    );
  },
];

function targets(
  mod: Mod,
  script: string,
  writesTsconfig: boolean,
): Record<string, TargetConfiguration> {
  const plugin = normalizePath(relative(mod.root, mod.plugin)) || '.';
  const inPlugin = (path: string) =>
    `{workspaceRoot}/${joinPathFragments(mod.plugin, path)}`;
  const manifest = inPlugin('.claude-plugin/plugin.json');
  return {
    // The types follow the Claude Code version, the manifest (its name and
    // its `dependencies`) and the hooks file (its `modules` path is in the
    // generated tsconfig), not the code of the hooks. Claude Code writes the
    // plugin root's tsconfig.json only when the plugin has none, so a
    // plugin's own is no output, which a cache replay would write over.
    generate: {
      executor: 'nx:run-commands',
      options: {
        command: `node "${script}" "${plugin}"`,
        cwd: '{projectRoot}',
      },
      cache: true,
      inputs: [manifest, `{workspaceRoot}/${mod.hooks}`, claudeVersion],
      outputs: [
        inPlugin('.claude-plugin/types'),
        ...(writesTsconfig ? [inPlugin('tsconfig.json')] : []),
      ],
    },
    // The project's tsconfig.json: the one Claude Code writes when the plugin
    // root is the project root, or the project's own, which extends the
    // generated one. It reads the generated files, so the output of each task
    // it depends on is an input.
    typecheck: {
      executor: 'nx:run-commands',
      options: { command: 'tsc -p tsconfig.json', cwd: '{projectRoot}' },
      cache: true,
      inputs: ['default', { dependentTasksOutputFiles: '**/*' }],
    },
    // A test of a mod imports `claude-code/testing`, which only this command
    // gives, so the test area gives a mod no `node --test`. The command reads
    // the defaults of the manifest's `userConfig`, which may sit above the
    // project.
    test: {
      executor: 'nx:run-commands',
      options: { command: 'claude plugin test {projectRoot}' },
      cache: true,
      inputs: ['{projectRoot}/**/*', manifest, claudeVersion],
    },
  };
}
