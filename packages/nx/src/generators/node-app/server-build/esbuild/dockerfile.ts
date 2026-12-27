import { preloadArguments } from '../../start-command.ts';
import {
  buildShaLines,
  buildStages,
  header,
  jsonOnlyLines,
  startCommand,
} from '../build-stages.ts';
import type { Image } from '../contract.ts';

/** The command of the image. */
export function start(projectRoot: string): string {
  return startCommand([
    '--enable-source-maps',
    ...preloadArguments(`${projectRoot}/dist`, 'js'),
    `${projectRoot}/dist/server.js`,
  ]);
}

export function dockerfile(image: Image): string {
  const { projectRoot, port, spa } = image;
  const spaCopy = spa
    ? `COPY --from=build /workspace/${spa.projectRoot}/dist ./${spa.projectRoot}/dist\n`
    : '';
  // The backend serves the web build that UI_ROOT names (pair).
  const uiRoot = spa ? ` UI_ROOT=/app/${spa.projectRoot}/dist` : '';
  return `${header(projectRoot)}
${buildStages(image, { watch: true })}
FROM base AS runtime
${buildShaLines}ENV NODE_ENV=production HOST=0.0.0.0 PORT=${port} BUILD_SHA=$BUILD_SHA${uiRoot}
${jsonOnlyLines}WORKDIR /app
COPY --from=dependencies /workspace ./
COPY --from=build /workspace/${projectRoot}/dist ./${projectRoot}/dist
${spaCopy}USER node
EXPOSE ${port}
${start(projectRoot)}
`;
}
