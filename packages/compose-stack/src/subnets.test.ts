import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ComposeStack } from './index.ts';
import { app } from './testing/app.ts';
import { engineOfItsOwn } from './testing/engine-of-its-own.ts';
import { IMAGE, engine, objects, skipRemote } from './testing/engine.ts';

/** 15 of 16 parts of 10.237.0.0/16. Only 10.237.240.0/20 is free. */
const TAKEN = [
  '10.237.0.0/17',
  '10.237.128.0/18',
  '10.237.192.0/19',
  '10.237.224.0/20',
];

test(
  'on an engine with no stack yet, a start draws another subnet until it has one that no network holds, and makes the network outside with no label of the owner',
  { skip: skipRemote },
  async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using own = await engineOfItsOwn(scene.owner, t.signal);
    for (const Subnet of TAKEN)
      await own.docker.networks.create({
        Name: `taken-${Subnet.replaceAll(/[./]/g, '-')}`,
        IPAM: { Config: [{ Subnet }] },
      });
    await using shop = await app({
      services: { web: { image: IMAGE, command: ['sleep', '3600'] } },
    });
    const stacks = new ComposeStack({
      owner: own.owner,
      environment: process.env,
      clock: globalThis,
      name: 'shop',
      files: [shop.file],
    });

    // Act: the chance that all three draw a free subnet at once is 1 in 4096.
    const started = await Promise.all(
      Array.from({ length: 3 }, () =>
        stacks.start({ logDirectory: shop.logDirectory }, { signal: t.signal }),
      ),
    );

    // Assert
    const { networks, containers } = objects(own.docker, {});
    const subnets = await Promise.all(
      (await networks()).map(async ({ name }) => {
        const network = await own.docker.networks.find(name);
        return (await network?.inspect())?.IPAM?.Config?.[0]?.Subnet ?? '';
      }),
    );
    assert.equal(new Set(subnets).size, 3);
    assert.deepEqual(
      subnets.filter(
        (subnet) => !/^10\.237\.2(?:4\d|5[0-5])\.\d+\/26$/.test(subnet),
      ),
      [],
    );
    assert.equal((await containers()).length, 3);
    const outside = await own.docker.networks.find('compose-stack-outside');
    assert.deepEqual((await outside?.inspect())?.Labels, {});
    for (const stack of started) await stack[Symbol.asyncDispose]();
  },
);
