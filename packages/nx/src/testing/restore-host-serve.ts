import { type Tree, updateJson } from '@nx/devkit';
import { stringify } from 'yaml';

import { watchStages } from '../generators/node-app/server-build/build-stages.ts';
import { envComments } from '../generators/node-app/source/env-example.ts';
import { uiComment, uiMountComment } from '../generators/pair/files.ts';
import {
  buildLineBefore,
  buildShaLinesBefore,
  dockerTargets,
  envCommentsBefore,
  hostServeEnv,
  logsProtocolLines,
  serviceBeforeWatch,
  uiCommentBefore,
} from '../migrations/update-0-8-843/written-before-watch.ts';
import { generatedFile } from './generator-tree.ts';
import { removeCollector } from './remove-telemetry.ts';
import { replaceIn } from './replace-in.ts';
import { restoreDefaultPorts } from './restore-default-ports.ts';
import { restoreOptionalEndpoint } from './restore-optional-endpoint.ts';
import { restoreTerminus } from './restore-terminus.ts';

const app = {
  projectRoot: 'apps/backend',
  name: 'backend',
  projectName: '@acme/backend',
  port: 3000,
};

/**
 * Brings the backend that today's node-app wrote in `apps/backend` back to the
 * one of 0.8.841: serve ran the server on the host, and the service had no
 * watch. What prisma added to serve stays.
 */
export function restoreHostServe(tree: Tree): void {
  restoreDefaultPorts(tree);
  restoreTerminus(tree);
  restoreOptionalEndpoint(tree);
  removeCollector(tree);
  updateJson(
    tree,
    `${app.projectRoot}/package.json`,
    (manifest: { nx: { targets: { serve: { dependsOn?: string[] } } } }) => {
      const { dependsOn = [] } = manifest.nx.targets.serve;
      Object.assign(manifest.nx.targets, dockerTargets(app), {
        serve: {
          dependsOn: ['^build', ...dependsOn],
          options: { env: { ...hostServeEnv } },
        },
      });
      return manifest;
    },
  );
  for (const file of ['.env.example', '.env'])
    replaceIn(
      tree,
      file,
      envCommentsBefore.map((before, index) => [
        envComments[index] ?? '',
        before,
      ]),
    );
  replaceIn(tree, 'src/env.ts', [[logsProtocolLines, '']]);
  const appPath = `${app.projectRoot}/src/app.ts`;
  tree.write(
    appPath,
    generatedFile(tree, appPath).replace(
      uiComment,
      () => `${uiMountComment}${uiCommentBefore}`,
    ),
  );
  if (
    generatedFile(tree, `${app.projectRoot}/Dockerfile`).includes(' AS watch')
  )
    replaceIn(tree, 'Dockerfile', [
      ['FROM manifests AS source\n', 'FROM manifests AS build\n'],
      [watchStages(app.projectName), ''],
    ]);
  replaceIn(tree, 'Dockerfile', [
    [
      '# Build from the workspace root: `docker compose build backend`.\n',
      buildLineBefore(app.projectName),
    ],
    [
      `# The commit this image is built from; /api/healthz reports it. An image built
# without it does not start (env.ts).
ARG BUILD_SHA
`,
      buildShaLinesBefore,
    ],
  ]);
  tree.write(
    'compose.yml',
    `services:
  # @zukhruf/nx:node-app adds this service when it is missing, and keeps the one that is here.
${stringify(
  { backend: { profiles: ['backend'], ...serviceBeforeWatch(app).definition } },
  { lineWidth: 0 },
).replaceAll(/^(?=.)/gm, '  ')}`,
  );
  tree.delete('.env.example');
  tree.delete('.env');
}
