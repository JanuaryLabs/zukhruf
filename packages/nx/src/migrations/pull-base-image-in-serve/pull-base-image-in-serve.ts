import { isDeepStrictEqual } from 'node:util';

import { type Tree, joinPathFragments, readJson } from '@nx/devkit';

import { appDirectory } from '../../generators/app-directory.ts';
import {
  baseImage,
  pullFirst,
  pullTarget,
  pullTargetName,
} from '../../generators/node-app/project/package-json.ts';
import {
  isServedInStack,
  usesCompose,
} from '../../generators/node-app/served-in-stack.ts';
import { noSyntaxLine } from '../../generators/node-app/server-build/build-stages.ts';
import {
  type ProjectManifest,
  migrateBackends,
  projectRootsWith,
  updateJsonIfChanged,
} from '../workspace.ts';

const name = 'pull-base-image-in-serve';

/** The first line that node-app wrote. */
export const appSyntaxLine = '# syntax=docker/dockerfile:1\n';
/** The first line that prisma wrote. */
export const migrationSyntaxLine = '# syntax=docker/dockerfile:1.7-labs\n';

/** Docker reads a directive only above the first line that is none. */
const syntaxDirective = /^(?:#[ \t]*\w+[ \t]*=.*\r?\n)*?#[ \t]*syntax[ \t]*=/i;

const anyDirective = /^#[ \t]*[a-z]\w*[ \t]*=/i;

const buildArgument = /\$(?:(\w+)|\{(\w+)(?::?-([^}]*))?\})/g;

const fromLine =
  /^[ \t]*FROM[ \t]+(?:--\S+[ \t]+)*(\S+)(?:[ \t]+AS[ \t]+(\S+))?/i;

/**
 * #11736, ADR 0046: a Dockerfile names no frontend, so a cached build does not
 * ask the registry for one, and a target before serve refreshes the base image.
 */
export default async function pullBaseImageInServe(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const migrationSteps = projectRootsWith(tree, 'prisma.config.ts')
    .flatMap((root) =>
      removeSyntaxLine(
        tree,
        joinPathFragments(root, 'Dockerfile.migration'),
        migrationSyntaxLine,
      ),
    )
    .map((step) => `${name}: ${step}`);
  const { nextSteps } = await migrateBackends(tree, name, (root) => [
    ...removeSyntaxLine(
      tree,
      joinPathFragments(root, 'Dockerfile'),
      appSyntaxLine,
    ),
    ...pullBeforeServe(tree, root),
  ]);
  return { nextSteps: [...migrationSteps, ...nextSteps] };
}

function removeSyntaxLine(tree: Tree, path: string, written: string): string[] {
  const dockerfile = tree.read(path, 'utf-8') ?? '';
  if (dockerfile.startsWith(written)) {
    const rest = dockerfile.slice(written.length);
    // Docker reads no directive below a comment, so none goes above one of a person.
    tree.write(path, anyDirective.test(rest) ? rest : noSyntaxLine + rest);
    return [];
  }
  if (!syntaxDirective.test(dockerfile)) return [];
  return [
    `${path} has a syntax directive that the generators did not write, so it stays, and each build asks the registry for that frontend first, also a cached build. Remove the line when the Dockerfile builds without it`,
  ];
}

/** Each image that a FROM takes from a registry, with the default of each build argument in its name. */
function registryImages(dockerfile: string): string[] {
  const [head = '', ...stages] = dockerfile.split(/^(?=[ \t]*FROM\s)/im);
  const defaults = new Map<string, string>();
  const expand = (text: string) =>
    text.replaceAll(
      buildArgument,
      (written, plain?: string, braced?: string, fallback?: string) =>
        defaults.get(plain ?? braced ?? '') ?? fallback ?? written,
    );
  // A FROM reads only the arguments above the first FROM.
  for (const [, words = ''] of head.matchAll(/^[ \t]*ARG[ \t](.*)$/gim))
    for (const [, argument = '', , value = ''] of words.matchAll(
      /(\w+)=(["']?)(\S*?)\2(?=\s|$)/g,
    ))
      defaults.set(argument, expand(value));

  const local = new Set(['scratch']);
  const images = new Set<string>();
  for (const stage of stages) {
    const [, from = '', stageName] = fromLine.exec(stage) ?? [];
    const image = expand(from);
    if (!local.has(image.toLowerCase())) images.add(image);
    if (stageName !== undefined) local.add(stageName.toLowerCase());
  }
  return [...images];
}

/** Gives a backend the target, and serve and its form with a name the dependency on it. A serve that runs on this machine builds no image. */
function pullBeforeServe(tree: Tree, root: string): string[] {
  const app = appDirectory(root);
  const path = joinPathFragments(root, 'package.json');
  const manifest = readJson<ProjectManifest>(tree, path);
  // node-app that ran again before this migration wrote the target, and left serve as it was.
  const own = manifest.nx?.targets?.[pullTargetName] ?? pullTarget;
  if (!isDeepStrictEqual(own, pullTarget) || !usesCompose(tree, app)) return [];

  const dockerfile = joinPathFragments(root, 'Dockerfile');
  const images = registryImages(tree.read(dockerfile, 'utf-8') ?? '');
  const others = images.filter((image) => image !== baseImage);
  const pulled = images.includes(baseImage);
  const named = others.join(' and ');
  const replacement =
    others.length > 0 ? named : 'the image of your Dockerfile';
  const byHand = `By hand: give ${root} the target ${JSON.stringify({ [pullTargetName]: pullTarget })}${pulled ? '' : ` with ${replacement} in place of ${baseImage}`}, and put "${pullTargetName}" in the dependsOn of serve`;
  const notPulled =
    pulled && others.length > 0
      ? [
          `${dockerfile} also starts from ${named}, which the target "${pullTargetName}" of ${root} does not pull, so nothing refreshes it. By hand: add a docker pull of ${named} to the command of that target`,
        ]
      : [];
  if (!isServedInStack(tree, app))
    return [
      `serve of ${root} is a Compose command that this migration does not read, so it stays, and nothing refreshes its base image. ${byHand}`,
      ...notPulled,
    ];
  if (!pulled)
    return [
      `${dockerfile} does not start from ${baseImage}, so serve of ${root} stays, and nothing refreshes its base image. ${byHand}`,
    ];

  updateJsonIfChanged(tree, path, manifest, ({ nx }) => {
    const targets = nx?.targets ?? {};
    const { serve, portless } = targets;
    targets[pullTargetName] = { ...pullTarget };
    if (serve !== undefined) serve.dependsOn = pullFirst(serve.dependsOn);
    if (portless?.command?.startsWith('portless compose ') === true)
      portless.dependsOn = pullFirst(portless.dependsOn);
  });
  return notPulled;
}
