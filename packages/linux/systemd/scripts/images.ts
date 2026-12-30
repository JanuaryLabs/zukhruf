// Builds the image of each machine of the tests, so that no test waits for a
// build. The archive of Ubuntu answers in up to 13 s for each file, so its
// image took 245 s on 2026-12-30, and the tests that waited for it ran into
// their limit of 300 s (#12032). In a job of GitHub Actions that hands over the
// access to its cache, the builds read and write that cache.
import { join } from 'node:path';

import { Command, ExitError } from '@zukhruf/process';

import { DISTRIBUTIONS, imageRecipe } from '../src/testing/machine.ts';

const inActions = process.env.ACTIONS_RUNTIME_TOKEN !== undefined;

const targets = await Promise.all(
  DISTRIBUTIONS.map(async (distribution) => {
    const { tag, buildargs } = await imageRecipe(distribution);
    const cache = `type=gha,scope=${tag.replace(':', '-')}`;
    return [
      `systemd-${distribution.release}`,
      {
        context: join(import.meta.dirname, '../src/testing'),
        args: buildargs,
        tags: [tag],
        attest: ['type=provenance,disabled=true'],
        ...(inActions && {
          'cache-from': [cache],
          // A cache that takes no write leaves the image as good as before.
          'cache-to': [`${cache},mode=max,ignore-error=true`],
        }),
      },
    ] as const;
  }),
);

// The engine's own builder, so the images are on the engine when the builds end.
const bake = await new Command(
  'docker',
  ['buildx', 'bake', '--builder', 'default', '--file', '-'],
  { env: process.env, clock: globalThis },
).start({ stdout: 'inherit', stderr: 'inherit' });
bake.stdin.end(
  JSON.stringify({
    group: { default: { targets: targets.map(([name]) => name) } },
    target: Object.fromEntries(targets),
  }),
);
const end = await bake.ended;
if (end.exitCode !== 0) throw new ExitError('docker buildx bake', end);
