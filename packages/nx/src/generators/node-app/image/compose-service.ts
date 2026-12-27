import { posix } from 'node:path';

import type { Tree } from '@nx/devkit';

import { addComposeService, asRecord, composePath } from '../../compose.ts';
import type { App } from '../node-app.ts';
import { imageTagFor } from '../project/package-json.ts';

/** Returns what to tell the person when the service of that name is of another app. */
export function addAppService(
  tree: Tree,
  app: Pick<App, 'projectRoot' | 'name' | 'projectName' | 'port'>,
): string | undefined {
  const { projectRoot, name, projectName, port } = app;
  const variable = name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const { existing } = addComposeService(tree, {
    name,
    generator: 'node-app',
    definition: {
      image: `\${${variable}_IMAGE:-${imageTagFor(projectName)}}`,
      build: {
        context: '.',
        dockerfile: `${projectRoot}/Dockerfile`,
        args: { BUILD_SHA: '${BUILD_SHA:-local}' },
      },
      env_file: [
        {
          path: `\${${variable}_ENV_FILE:-${projectRoot}/.env}`,
          required: false,
        },
      ],
      // The app's .env has HOST=127.0.0.1, which no published port reaches in a container.
      environment: { HOST: '0.0.0.0', PORT: port },
      ports: [`127.0.0.1:\${${variable}_PORT:-0}:${port}`],
    },
  });
  const built = builtDockerfile(existing);
  if (built === undefined || built.startsWith(`${projectRoot}/`)) {
    return undefined;
  }
  return `${projectRoot} gets no service in ${composePath}: the service ${name} is there and builds ${built}, not ${projectRoot}/Dockerfile. Add a service of another name by hand.`;
}

/** The Dockerfile that a service builds, or undefined when the file does not say it as a path of the workspace. */
function builtDockerfile(service: unknown): string | undefined {
  const build = asRecord(service)?.['build'];
  const {
    context = '.',
    dockerfile = 'Dockerfile',
    dockerfile_inline: inline,
  } = typeof build === 'string'
    ? { context: build }
    : (asRecord(build) ?? { context: null });
  if (
    typeof context !== 'string' ||
    typeof dockerfile !== 'string' ||
    inline !== undefined ||
    [context, dockerfile].some((path) => /^\/|\$|:/.test(path))
  ) {
    return undefined;
  }
  return posix.join(context, dockerfile);
}
