import { Command } from '@zukhruf/process';

import { IMAGE, IMAGES, SLEEP } from './images.ts';

/** The variables that select the engine of this test run, and the options of its Node.js. */
const CHILD_VARIABLES = Object.fromEntries(
  [
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'NODE_OPTIONS',
  ].flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  }),
);

/** Starts a process that has `owner`, and runs `body`. */
export function owner(
  body: string,
  { labels }: { labels: Record<string, string> },
  signal: AbortSignal,
  environment: Record<string, string> = {},
) {
  const program = `
    import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
    import { DockerOwner } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
    const docker = await Docker.connect({ clock: globalThis, environment: process.env });
    const owner = new DockerOwner({ docker, images: ${JSON.stringify(IMAGES)}, labels: ${JSON.stringify(labels)}, clock: globalThis });
    ${body}`;
  return new Command(
    process.execPath,
    ['--input-type=module', '--eval', program],
    {
      name: 'the owner',
      env: { ...CHILD_VARIABLES, ...environment },
      clock: globalThis,
    },
  ).start({ stderr: 'inherit', signal });
}

/** What a process creates with the labels of its owner, one of each kind. The container never starts. */
export const CREATE_EACH_KIND = `
  const Labels = await owner.labels();
  await docker.volumes.create({ Labels });
  await docker.networks.create({ Name: 'reaper-' + process.pid + '-' + Date.now(), Labels });
  const created = await docker.containers.create({ Image: ${JSON.stringify(IMAGE)}, Labels });
  await created.commit();
  const first = await owner.container(${JSON.stringify(SLEEP)}, { firstProcess: true });
  await first.container.start();`;

export const STAY = `await new Promise((resolve) => process.stdin.resume().on('end', resolve));`;
