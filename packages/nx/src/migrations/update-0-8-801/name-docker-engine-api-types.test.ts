import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import nameDockerEngineApiTypes from './name-docker-engine-api-types.ts';

const prefix = 'name-docker-engine-api-types:';

void test.each(
  [
    {
      title:
        'a type-only import of EngineApi becomes an import of each type that the file reads, once and in order',
      before: `import type { EngineApi, Environment } from '@zukhruf/docker';

export function mounts(config: EngineApi.HostConfig): EngineApi.Mount[] {
  return config.Mounts ?? [];
}
export type Read = (env: Environment) => Promise<Map<string, EngineApi.HostConfig>>;
`,
      after: `import type { HostConfig, Mount, Environment } from '@zukhruf/docker';

export function mounts(config: HostConfig): Mount[] {
  return config.Mounts ?? [];
}
export type Read = (env: Environment) => Promise<Map<string, HostConfig>>;
`,
      info: [
        `1 imports HostConfig and Mount from '@zukhruf/docker' in place of EngineApi, and renames its 3 uses in the file`,
      ],
    },
    {
      title:
        'EngineApi in an import of values becomes types that are marked as types, with or without its own marker',
      before: `import { Docker, type EngineApi } from "@zukhruf/docker";
import { EngineApi as Api, parseHost } from "@zukhruf/docker";

export const body: EngineApi.ContainerCreateRequest = { Image: 'alpine' };
export const docker = new Docker(parseHost('unix:///var/run/docker.sock'));
export type Event = Api.EventMessage;
`,
      after: `import { Docker, type ContainerCreateRequest, type EventMessage } from "@zukhruf/docker";
import { parseHost } from "@zukhruf/docker";

export const body: ContainerCreateRequest = { Image: 'alpine' };
export const docker = new Docker(parseHost('unix:///var/run/docker.sock'));
export type Event = EventMessage;
`,
      info: [
        `1 imports ContainerCreateRequest and EventMessage from '@zukhruf/docker' in place of EngineApi, and renames its 2 uses in the file`,
        `2 no longer imports EngineApi from '@zukhruf/docker', since the file reads no type through it here`,
      ],
    },
    {
      title: 'EngineApi.Volume becomes VolumeInspect, beside the handle Volume',
      before: `import type { EngineApi, Volume } from '@zukhruf/docker';

export type Inspect = (volume: Volume) => Promise<EngineApi.Volume>;
`,
      after: `import type { VolumeInspect, Volume } from '@zukhruf/docker';

export type Inspect = (volume: Volume) => Promise<VolumeInspect>;
`,
      info: [
        `1 imports VolumeInspect from '@zukhruf/docker' in place of EngineApi, and renames its 1 use in the file`,
      ],
    },
    {
      title: 'a heritage clause takes the plain name',
      before: `import type { EngineApi as E } from '@zukhruf/docker';

export interface Body extends E.HostConfig {
  readonly name: string;
}
`,
      after: `import type { HostConfig } from '@zukhruf/docker';

export interface Body extends HostConfig {
  readonly name: string;
}
`,
      info: [
        `1 imports HostConfig from '@zukhruf/docker' in place of EngineApi, and renames its 1 use in the file`,
      ],
    },
    {
      title:
        'a type whose name the module, an inner type or a global one has is imported under an alias',
      before: `import type { EngineApi } from '@zukhruf/docker';
import { Mount } from './mount.ts';

const ExecConfig = { AttachStdout: true };
export type Attach = (mount: Mount, exec: EngineApi.ExecConfig) => EngineApi.Mount;
export function first<HostConfig>(config: HostConfig, own: EngineApi.HostConfig) {
  return [config, own, ExecConfig];
}
export type State = [ContainerState, EngineApi.ContainerState];
`,
      after: `import type { ContainerState as ZukhrufContainerState, ExecConfig as ZukhrufExecConfig, HostConfig as ZukhrufHostConfig, Mount as ZukhrufMount } from '@zukhruf/docker';
import { Mount } from './mount.ts';

const ExecConfig = { AttachStdout: true };
export type Attach = (mount: Mount, exec: ZukhrufExecConfig) => ZukhrufMount;
export function first<HostConfig>(config: HostConfig, own: ZukhrufHostConfig) {
  return [config, own, ExecConfig];
}
export type State = [ContainerState, ZukhrufContainerState];
`,
      info: [
        `1 imports ContainerState as ZukhrufContainerState, ExecConfig as ZukhrufExecConfig, HostConfig as ZukhrufHostConfig and Mount as ZukhrufMount from '@zukhruf/docker' in place of EngineApi, and renames its 4 uses in the file`,
      ],
    },
    {
      title:
        'a property and a local value of the name of a type do not clash with it, and a value named as the namespace stays',
      before: `import type { EngineApi } from '@zukhruf/docker';

export interface Options {
  HostConfig?: Omit<EngineApi.HostConfig, 'Mounts'>;
}
export function read(options: Options) {
  const { HostConfig, ...rest } = options;
  return { HostConfig, ...rest };
}
export const port = (EngineApi: { HostConfig: number }) => EngineApi.HostConfig;
`,
      after: `import type { HostConfig } from '@zukhruf/docker';

export interface Options {
  HostConfig?: Omit<HostConfig, 'Mounts'>;
}
export function read(options: Options) {
  const { HostConfig, ...rest } = options;
  return { HostConfig, ...rest };
}
export const port = (EngineApi: { HostConfig: number }) => EngineApi.HostConfig;
`,
      info: [
        `1 imports HostConfig from '@zukhruf/docker' in place of EngineApi, and renames its 1 use in the file`,
      ],
    },
    {
      title:
        'an import of EngineApi that the file does not read goes with its line',
      before: `import type { EngineApi } from '@zukhruf/docker';
import { open } from 'node:fs/promises';

export const file = await open('a');
`,
      after: `import { open } from 'node:fs/promises';

export const file = await open('a');
`,
      info: [
        `1 no longer imports EngineApi from '@zukhruf/docker', since the file reads no type through it here`,
      ],
    },
    {
      title:
        'a read through a namespace import or a type import() loses EngineApi in place',
      before: `import type * as docker from '@zukhruf/docker';

export type Host = docker.EngineApi.HostConfig;
export type Inspected = import('@zukhruf/docker').EngineApi.Volume;
export interface Body extends docker.EngineApi.ContainerConfig {}
`,
      after: `import type * as docker from '@zukhruf/docker';

export type Host = docker.HostConfig;
export type Inspected = import('@zukhruf/docker').VolumeInspect;
export interface Body extends docker.ContainerConfig {}
`,
      info: [
        `3 reads docker.HostConfig in place of docker.EngineApi.HostConfig`,
        `4 reads VolumeInspect of import('@zukhruf/docker') in place of EngineApi.Volume`,
        `5 reads docker.ContainerConfig in place of docker.EngineApi.ContainerConfig`,
      ],
    },
    {
      title:
        'a read through import = require, or through a namespace import inside declare module, loses EngineApi in place',
      before: `import docker = require('@zukhruf/docker');

export type Host = docker.EngineApi.HostConfig;
declare module 'engine' {
  import type * as inner from '@zukhruf/docker';
  export type Inspected = inner.EngineApi.Volume;
}
`,
      after: `import docker = require('@zukhruf/docker');

export type Host = docker.HostConfig;
declare module 'engine' {
  import type * as inner from '@zukhruf/docker';
  export type Inspected = inner.VolumeInspect;
}
`,
      info: [
        `3 reads docker.HostConfig in place of docker.EngineApi.HostConfig`,
        `6 reads inner.VolumeInspect in place of inner.EngineApi.Volume`,
      ],
    },
    {
      title:
        'each comment inside the braces of an import stays, where EngineApi becomes types and where it goes',
      before: `import {
  // the client of the daemon
  Docker,
  type EngineApi, // the bodies
} from '@zukhruf/docker';
import {
  EngineApi as Api, // unused
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- needed until 2027
  parseHost,
} from '@zukhruf/docker';

export const body: EngineApi.HostConfig = {};
export const docker = new Docker(parseHost('unix:///var/run/docker.sock'));
`,
      after: `import {
  // the client of the daemon
  Docker,
  type HostConfig, // the bodies
} from '@zukhruf/docker';
import {
  // unused
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- needed until 2027
  parseHost,
} from '@zukhruf/docker';

export const body: HostConfig = {};
export const docker = new Docker(parseHost('unix:///var/run/docker.sock'));
`,
      info: [
        `4 imports HostConfig from '@zukhruf/docker' in place of EngineApi, and renames its 1 use in the file`,
        `7 no longer imports EngineApi from '@zukhruf/docker', since the file reads no type through it here`,
      ],
    },
    {
      title:
        'a type whose name a global one has, which the file reads only in a heritage clause, is imported under an alias',
      before: `import type { EngineApi } from '@zukhruf/docker';

export type Host = EngineApi.HostConfig;
export interface Own extends HostConfig {
  readonly name: string;
}
`,
      after: `import type { HostConfig as ZukhrufHostConfig } from '@zukhruf/docker';

export type Host = ZukhrufHostConfig;
export interface Own extends HostConfig {
  readonly name: string;
}
`,
      info: [
        `1 imports HostConfig as ZukhrufHostConfig from '@zukhruf/docker' in place of EngineApi, and renames its 1 use in the file`,
      ],
    },
    {
      title:
        'a type whose name and alias the file has is imported under an alias with a number',
      before: `import type { EngineApi } from '@zukhruf/docker';
import type { HostConfig, ZukhrufHostConfig } from './host.ts';

export type Hosts = [HostConfig, ZukhrufHostConfig, EngineApi.HostConfig];
`,
      after: `import type { HostConfig as ZukhrufHostConfig2 } from '@zukhruf/docker';
import type { HostConfig, ZukhrufHostConfig } from './host.ts';

export type Hosts = [HostConfig, ZukhrufHostConfig, ZukhrufHostConfig2];
`,
      info: [
        `1 imports HostConfig as ZukhrufHostConfig2 from '@zukhruf/docker' in place of EngineApi, and renames its 1 use in the file`,
      ],
    },
  ],
  ({ title, before, after, info }) =>
    test(`${title}, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      const path = 'libs/engine/src/engine.ts';
      tree.write(path, before);

      const { nextSteps } = await nameDockerEngineApiTypes(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(
        nextSteps,
        info.map((line) => `${prefix} ${path}:${line}`),
      );

      const { nextSteps: again } = await nameDockerEngineApiTypes(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(again, []);
    }),
);

const byName = `import each type by its own name from '@zukhruf/docker' (EngineApi.Volume is VolumeInspect) by hand.`;
const text = `names EngineApi in text, so it stays; write each type by its own name by hand (EngineApi.Volume is VolumeInspect), or generate the file again.`;

void test.each(
  [
    {
      title: 'typeof EngineApi',
      path: 'apps/api/src/docker.ts',
      code: `import type { EngineApi } from '@zukhruf/docker';

export type Api = typeof EngineApi;
`,
      warnings: [`3 reads typeof EngineApi, so it stays; ${byName}`],
    },
    {
      title: 'a type import() of EngineApi itself',
      path: 'apps/api/src/docker.ts',
      code: `export type Api = import('@zukhruf/docker').EngineApi;
`,
      warnings: [`1 names the namespace EngineApi, so it stays; ${byName}`],
    },
    {
      title: 'an import alias of a type or of EngineApi',
      path: 'apps/api/src/docker.ts',
      code: `import type { EngineApi } from '@zukhruf/docker';
import type * as docker from '@zukhruf/docker';

import Host = EngineApi.HostConfig;
import Api = docker.EngineApi;
`,
      warnings: [
        `4 gives EngineApi or a type of it another name, so it stays; ${byName}`,
        `5 gives EngineApi or a type of it another name, so it stays; ${byName}`,
      ],
    },
    {
      title: 'an export of the imported EngineApi',
      path: 'apps/api/src/docker.ts',
      code: `import type { EngineApi } from '@zukhruf/docker';

export type { EngineApi };
export default EngineApi;
`,
      warnings: [
        `3 exports the namespace EngineApi, so it stays; ${byName}`,
        `4 exports the namespace EngineApi, so it stays; ${byName}`,
      ],
    },
    {
      title: 'a re-export of EngineApi or of the whole module',
      path: 'apps/api/src/docker.ts',
      code: `export type { EngineApi as Api } from '@zukhruf/docker';
export * from '@zukhruf/docker';
`,
      warnings: [
        `1 re-exports EngineApi of '@zukhruf/docker', which no longer exports it, so it stays; re-export each type that a module reads through this file by its own name (EngineApi.Volume is VolumeInspect) by hand.`,
        `2 re-exports every name of '@zukhruf/docker', which no longer exports EngineApi; where a module reads EngineApi through this file, read each type by its own name by hand (EngineApi.Volume is VolumeInspect).`,
      ],
    },
    {
      title: 'an export of a name of the whole module',
      path: 'apps/api/src/docker.cts',
      code: `import * as docker from '@zukhruf/docker';
export import engine = require('@zukhruf/docker');

export { docker };
export default docker;
`,
      warnings: [2, 4, 5].map(
        (line) =>
          `${line} re-exports every name of '@zukhruf/docker', which no longer exports EngineApi; where a module reads EngineApi through this file, read each type by its own name by hand (EngineApi.Volume is VolumeInspect).`,
      ),
    },
    {
      title: 'an import alias of a name of the whole module',
      path: 'apps/api/src/docker.ts',
      code: `import * as docker from '@zukhruf/docker';
import d = docker;

export type Host = d.EngineApi.HostConfig;
`,
      warnings: [
        `2 gives another name to '@zukhruf/docker', which no longer exports EngineApi; where code reads EngineApi through that name, read each type by its own name by hand (EngineApi.Volume is VolumeInspect).`,
      ],
    },
    {
      title: 'an import of EngineApi inside declare module',
      path: 'apps/api/src/docker.ts',
      code: `declare module 'engine' {
  import type { EngineApi } from '@zukhruf/docker';
  export type Host = EngineApi.HostConfig;
}
`,
      warnings: [
        `2 imports EngineApi inside declare module, so it stays; ${byName}`,
      ],
    },
    {
      title: 'a comment and a string',
      path: 'apps/api/src/docker.ts',
      code: `import type { HostConfig } from '@zukhruf/docker';

/** The {@link EngineApi.HostConfig} of a container. */
export type Host = HostConfig;
export const label = 'EngineApi.HostConfig';
`,
      warnings: [`3 ${text}`, `5 ${text}`],
    },
    {
      title: 'an MDX file that names @zukhruf/docker',
      path: 'apps/docs/docker.mdx',
      code: `# Docker

\`@zukhruf/docker\` types it (\`EngineApi.HostConfig\`, not \`EngineApi.Mount\`).
`,
      warnings: [`3 ${text}`],
    },
    {
      title: 'a Markdown file that names @zukhruf/docker',
      path: 'libs/engine/etc/engine.api.md',
      code: `import { EngineApi } from '@zukhruf/docker';
export type Host = EngineApi.HostConfig;
`,
      warnings: [`1 ${text}`, `2 ${text}`],
    },
  ],
  ({ title, path, code, warnings }) =>
    test(`${title} stays, and a next step says what to do by hand`, async () => {
      const tree = generatorTree();
      tree.write(path, code);

      const { nextSteps } = await nameDockerEngineApiTypes(tree);

      assert.equal(tree.read(path, 'utf8'), code);
      assert.deepEqual(
        nextSteps,
        warnings.map((line) => `${prefix} ${path}:${line}`),
      );
    }),
);

test('a use by hand keeps the import of EngineApi beside the types that the file reads', async () => {
  const tree = generatorTree();
  const path = 'apps/api/src/docker.ts';
  tree.write(
    path,
    `import type { EngineApi } from '@zukhruf/docker';

export type Host = EngineApi.HostConfig;
export type Api = typeof EngineApi;
`,
  );

  const { nextSteps } = await nameDockerEngineApiTypes(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { HostConfig, EngineApi } from '@zukhruf/docker';

export type Host = HostConfig;
export type Api = typeof EngineApi;
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:4 reads typeof EngineApi, so it stays; ${byName}`,
    `${prefix} ${path}:1 imports HostConfig from '@zukhruf/docker' in place of EngineApi, and renames its 1 use in the file`,
  ]);
});

test('a file that reads EngineApi of another module, and a file under dist or node_modules, stay as they are', async () => {
  const tree = generatorTree();
  const files = new Map([
    [
      'libs/engine/src/other.ts',
      `import type { EngineApi } from '@acme/engine';
import { leaseContainer } from '@zukhruf/docker-lease';

export type Host = EngineApi.HostConfig;
export const lease = leaseContainer;
`,
    ],
    ['libs/engine/README.md', '`EngineApi` of `@zukhruf/docker-lease`\n'],
    [
      'libs/engine/dist/engine.ts',
      `import type { EngineApi } from '@zukhruf/docker';
`,
    ],
    [
      'libs/engine/node_modules/@zukhruf/docker/README.md',
      '`EngineApi` of `@zukhruf/docker`\n',
    ],
  ]);
  for (const [path, content] of files) tree.write(path, content);

  const { nextSteps } = await nameDockerEngineApiTypes(tree);

  for (const [path, content] of files)
    assert.equal(tree.read(path, 'utf8'), content);
  assert.deepEqual(nextSteps, []);
});
