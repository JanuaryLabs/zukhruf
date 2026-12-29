import { readFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';

import {
  type CreateNodes,
  type TargetConfiguration,
  createNodesFromFiles,
  normalizePath,
} from '@nx/devkit';

import { nearestRoot, projectRootFiles } from '../project-roots.ts';

/** A path to a compose.yml above the folder that it starts from: `path.module` is the one of the file, and each other path starts in the environment. */
const composeAbove = /"(?:\$\{path\.(\w+)\}\/)?((?:\.\.\/)+compose\.yml)"/g;

const environmentFile = /^src\/environments\/([^/]+)\/[^/]+\.tf$/;

// The freshness check ships in `scripts/` beside this file: `.ts` in the
// source that zukhruf runs, `.js` in the build that npm installs.
const checkPlanFresh = join(
  import.meta.dirname,
  'scripts',
  `check-plan-fresh${extname(import.meta.filename)}`,
);

// The state and the saved plans are encrypted with `tf_encryption_passphrase`
// in each of the 5 copies; the other secrets differ by project, and OpenTofu
// reports a missing variable itself.
const passphrase =
  ': "${TF_ENCRYPTION_PASSPHRASE:?TF_ENCRYPTION_PASSPHRASE missing: set it in the environment or in the .env file of the project}" && TF_VAR_tf_encryption_passphrase="$TF_ENCRYPTION_PASSPHRASE"';

/**
 * Gives the OpenTofu targets to each project root with environments: folders
 * `src/environments/<name>` with `*.tf` files. The checks need no secret; the
 * targets that read the encrypted state run through Varlock when the project
 * root holds a `.env.schema`, else they guard the passphrase. No `apply`: CI
 * applies.
 */
export const createNodes: CreateNodes = [
  '{package.json,**/package.json,project.json,**/project.json,**/src/**/*.tf,**/.env.schema}',
  (files, options, context) => {
    const rootFiles = projectRootFiles(
      files.filter((file) =>
        ['package.json', 'project.json'].includes(basename(file)),
      ),
      context.workspaceRoot,
    );
    const roots = new Set(rootFiles.map((file) => dirname(file)));
    const schemaRoots = new Set(
      files
        .filter((file) => basename(file) === '.env.schema')
        .map((file) => dirname(file)),
    );
    const environments = new Map<string, Set<string>>();
    const readers = new Set<string>();
    for (const file of files.filter((file) => file.endsWith('.tf'))) {
      const root = nearestRoot(roots, dirname(file));
      if (
        root !== undefined &&
        readsRootCompose(context.workspaceRoot, root, file)
      )
        readers.add(root);
      const name =
        root === undefined
          ? undefined
          : environmentFile.exec(normalizePath(relative(root, file)))?.[1];
      if (root !== undefined && name !== undefined) {
        environments.set(root, (environments.get(root) ?? new Set()).add(name));
      }
    }
    return createNodesFromFiles(
      (file) => {
        const root = dirname(file);
        const [first, ...rest] = [...(environments.get(root) ?? [])].toSorted();
        return first === undefined
          ? {}
          : {
              projects: {
                [root]: {
                  targets: targets(
                    root,
                    [first, ...rest],
                    context.workspaceRoot,
                    readers.has(root),
                    schemaRoots.has(root),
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

function readsRootCompose(
  workspaceRoot: string,
  root: string,
  file: string,
): boolean {
  return readFileSync(join(workspaceRoot, file), 'utf-8')
    .matchAll(composeAbove)
    .some(([, start, path = '']) => {
      const folder =
        start === 'module'
          ? dirname(file)
          : join(root, 'src/environments/name');
      return normalizePath(join(folder, path)) === 'compose.yml';
    });
}

function targets(
  root: string,
  environments: [string, ...string[]],
  workspaceRoot: string,
  readsCompose: boolean,
  hasSchema: boolean,
): Record<string, TargetConfiguration> {
  const inputs = [
    '{projectRoot}/src/**/*.tf',
    '{projectRoot}/src/**/*.hcl',
    { runtime: 'tofu version' },
  ];
  // `-c <name>` selects an environment; with none, the options select
  // production, else the first environment by name.
  const fallback = environments.includes('production')
    ? 'production'
    : environments[0];
  const inEnvironment = (
    command: string,
    dependsOn: string[] = [],
  ): TargetConfiguration => ({
    executor: 'nx:run-commands',
    options: { command, cwd: `{projectRoot}/src/environments/${fallback}` },
    configurations: Object.fromEntries(
      environments.map((name) => [
        name,
        { cwd: `{projectRoot}/src/environments/${name}` },
      ]),
    ),
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
  });
  // Every environment sits at the same depth, so one relative path serves
  // each configuration.
  const environmentFolder = join(
    workspaceRoot,
    root,
    'src/environments',
    environments[0],
  );
  const check = normalizePath(relative(environmentFolder, checkPlanFresh));
  const projectRoot = normalizePath(
    relative(environmentFolder, join(workspaceRoot, root)),
  );
  const secrets = hasSchema
    ? `varlock run --path "${projectRoot}/.env.schema" --`
    : passphrase;
  const compose = readsCompose
    ? ` "${normalizePath(relative(environmentFolder, join(workspaceRoot, 'compose.yml')))}"`
    : '';
  return {
    format: {
      executor: 'nx:run-commands',
      options: { command: 'tofu fmt -recursive', cwd: '{projectRoot}/src' },
    },
    'format:check': {
      executor: 'nx:run-commands',
      options: {
        command: 'tofu fmt -check -recursive',
        cwd: '{projectRoot}/src',
      },
      cache: true,
      inputs,
    },
    // `-lockfile=readonly`: a check never writes (ADR 0002), and `init` is
    // the target that records a provider change. `TF_DATA_DIR` keeps this
    // backend-less init out of the working directory of the real `init`.
    typecheck: {
      executor: 'nx:run-commands',
      options: {
        command: environments
          .map(
            (name) =>
              `tofu -chdir=environments/${name} init -backend=false -input=false -lockfile=readonly && tofu -chdir=environments/${name} validate`,
          )
          .join(' && '),
        cwd: '{projectRoot}/src',
        env: { TF_DATA_DIR: '.terraform/validate' },
      },
      cache: true,
      inputs: [
        ...inputs,
        ...(readsCompose ? ['{workspaceRoot}/compose.yml'] : []),
      ],
    },
    init: inEnvironment(`${secrets} tofu init -input=false`),
    preview: inEnvironment(`rm -f tfplan && ${secrets} tofu plan -out tfplan`, [
      'init',
    ]),
    show: inEnvironment(
      `node "${check}" "${projectRoot}"${compose} && ${secrets} tofu show tfplan`,
    ),
    output: inEnvironment(`${secrets} tofu output`),
  };
}
