import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';

import { appDirectory, projectNameOf } from '../../generators/app-directory.ts';
import { ComposeFileError, composePath } from '../../generators/compose.ts';
import { addAppService } from '../../generators/node-app/image/compose-service.ts';
import { declaredPort } from '../../generators/node-app/node-app.ts';
import { copyRuntime } from '../../generators/node-app/server-build/none/dockerfile.ts';
import { none } from '../../generators/node-app/server-build/none/none.ts';
import { buildExecutor } from '../../generators/node-app/server-build/server-builds.ts';
import { serviceBeforeWatch } from '../update-0-8-843/written-before-watch.ts';
import { nodeAppRoots } from '../workspace.ts';

const name = 'run-backends-in-compose';

/**
 * #11645, ADR 0043: each backend gets its service in compose.yml, and in an
 * image that runs the source the user of the container owns that source.
 */
export default async function runBackendsInCompose(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = nodeAppRoots(tree).flatMap((root) => [
    ...addService(tree, root),
    ...ownSource(tree, root),
  ]);
  await formatFiles(tree);
  return { nextSteps };
}

function addService(tree: Tree, root: string): string[] {
  const port = declaredPort(tree, root);
  const missing = [
    ...(tree.exists(joinPathFragments(root, 'Dockerfile'))
      ? []
      : ['no Dockerfile']),
    ...(port === undefined ? ['no line PORT=<number> in .env.example'] : []),
  ];
  if (port === undefined || missing.length > 0) {
    return [
      `${name}: ${root} has ${missing.join(' and ')}, so it gets no service in ${composePath}. Add that, then run npx nx g @zukhruf/nx:node-app ${root}.`,
    ];
  }
  try {
    const app = {
      ...appDirectory(root),
      projectName: projectNameOf(tree, root),
      port,
    };
    const nameTaken = addAppService(tree, app, serviceBeforeWatch(app));
    return nameTaken === undefined ? [] : [`${name}: ${nameTaken}`];
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return [`${name}: ${root} gets no service. ${error.message}`];
  }
}

function ownSource(tree: Tree, root: string): string[] {
  const path = joinPathFragments(root, 'Dockerfile');
  const dockerfile = tree.read(path, 'utf-8');
  if (dockerfile === null || buildExecutor(tree, root) !== none.executor) {
    return [];
  }
  const ownedCopy = copyRuntime(root);
  if (dockerfile.includes(ownedCopy)) return [];
  const rootCopy = `# .dockerignore keeps dist out of the context, so each dist here is of this build.
COPY --from=build --parents --exclude=**/node_modules /workspace/./**/dist /workspace/./${root}/src ./
`;
  if (!dockerfile.includes(rootCopy)) {
    return [
      `${name}: ${path} is not the Dockerfile that node-app wrote, so it stays. Compose watch cannot delete a file in the container when the image copies ${root}/src as root: copy it with --chown=1000:1000.`,
    ];
  }
  tree.write(
    path,
    dockerfile.replace(rootCopy, () => ownedCopy),
  );
  return [];
}
