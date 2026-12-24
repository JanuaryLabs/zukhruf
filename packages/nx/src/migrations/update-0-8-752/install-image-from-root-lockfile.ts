import {
  type Tree,
  formatFiles,
  joinPathFragments,
  readJson,
} from '@nx/devkit';

import { projectNameOf } from '../../generators/app-directory.ts';
import { installStages } from '../../generators/node-app/server-build/esbuild/dockerfile.ts';
import {
  type ProjectManifest,
  projectRootsWith,
  updateJsonIfChanged,
} from '../workspace.ts';

const name = 'install-image-from-root-lockfile';

/**
 * #10017. It searches for the Dockerfile and not for sdk-it.config.ts, because
 * Meddit dropped its generated client and kept the Dockerfile. One that lost a
 * text of node-app stays as a whole, with a next step (ADR 0017 decision 5).
 */
export default async function installImageFromRootLockfile(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = projectRootsWith(tree, 'Dockerfile').flatMap((root) =>
    moveImage(tree, root),
  );
  await formatFiles(tree);
  return { nextSteps };
}

/** Moves the image of one backend, and returns its next steps. */
function moveImage(tree: Tree, root: string): string[] {
  const path = joinPathFragments(root, 'Dockerfile');
  const manifestPath = joinPathFragments(root, 'package.json');
  const dockerfile = tree.read(path, 'utf-8');
  if (!dockerfile?.includes('prune-lockfile')) return [];

  const manifest = readJson<ProjectManifest & { name: string }>(
    tree,
    manifestPath,
  );
  const projectName = projectNameOf(tree, root);
  const edited = withInstallStages(dockerfile, {
    root,
    projectName,
    packageName: manifest.name,
  });
  if (edited === undefined) {
    return [
      `${name}: ${path} is not the Dockerfile that node-app wrote, so it stays and still installs from the lockfile of prune-lockfile. By hand: (1) split the build stage as node-app writes it now, into manifests (npm and the manifests), dependencies (FROM manifests, with RUN npm pkg delete devDependencies --workspaces --include-workspace-root && npm ci --omit=dev --ignore-scripts --workspace ${manifest.name}) and build (FROM manifests, with its own npm ci); (2) take npx nx run ${projectName}:prune-lockfile out of the build command; (3) in the runtime stage, put COPY --from=dependencies /workspace ./ in place of the COPY of ${root}/dist/package.json and ${root}/dist/package-lock.json and the npm ci after it; (4) remove the target prune-lockfile from ${manifestPath}.`,
    ];
  }
  tree.write(path, edited);
  const moved = `${name}: ${path} installs the packages of the backend from the root lockfile`;

  const { 'prune-lockfile': prune, ...others } = manifest.nx?.targets ?? {};
  if (prune === undefined) return [moved];
  if (
    prune.executor !== '@nx/js:prune-lockfile' ||
    JSON.stringify(others).includes('prune-lockfile')
  ) {
    return [
      moved,
      `${name}: the target prune-lockfile of ${manifestPath} stays, because it or a target that names it is not the one @nx/node wrote. The image does not need it: remove it when nothing else does.`,
    ];
  }
  updateJsonIfChanged(tree, manifestPath, manifest, ({ nx }) => {
    delete nx?.targets?.['prune-lockfile'];
  });
  return [moved];
}

/** The Dockerfile with each edit made, or undefined when it is not the one node-app wrote. */
function withInstallStages(
  dockerfile: string,
  app: { root: string; projectName: string; packageName: string },
): string | undefined {
  const { root, projectName, packageName } = app;
  const install = '\nRUN npm ci --ignore-scripts\n';
  // In the order of the file.
  const edits = [
    [
      'FROM node:lts-alpine AS build\nENV NX_DAEMON=false\n',
      'FROM node:lts-alpine AS manifests\n',
    ],
    [install, `\n${installStages(packageName)}`],
    [` \\\n && npx nx run ${projectName}:prune-lockfile`, ''],
    [
      `RUN npm install -g npm@latest
WORKDIR /app
# prune-lockfile writes the runtime manifest (type: module, runtime deps only)
# and a lockfile reduced to that closure.
COPY --from=build /workspace/${root}/dist/package.json /workspace/${root}/dist/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
`,
      'WORKDIR /app\nCOPY --from=dependencies /workspace ./\n',
    ],
  ] as const;

  // The first Dockerfile of node-app copied the tree before npm ci, so its
  // `manifests` stage would put the source in the image.
  if (dockerfile.split(install)[0]?.includes('\nCOPY . .')) return undefined;
  if (/ AS (?:manifests|dependencies)$/im.test(dockerfile)) return undefined;

  let edited = '';
  let end = 0;
  for (const [before, after] of edits) {
    const start = dockerfile.indexOf(before, end);
    if (start === -1 || dockerfile.split(before).length !== 2) return undefined;
    edited += dockerfile.slice(end, start) + after;
    end = start + before.length;
  }
  edited += dockerfile.slice(end);
  return edited.includes('prune-lockfile') ||
    edited.includes(`/${root}/dist/package`)
    ? undefined
    : edited;
}
