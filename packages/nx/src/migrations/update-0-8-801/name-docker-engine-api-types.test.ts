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
