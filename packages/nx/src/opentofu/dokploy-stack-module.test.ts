import assert from 'node:assert/strict';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { tofuOnPath } from '../testing/tofu.ts';

// The dokploy-stack OpenTofu module that each Dokploy host calls at ref=main
// (ADR 0015). Its own tests are the .tftest.hcl files beside it; this test
// runs them on a copy, so tofu init writes nothing into the source tree.
const moduleFolder = fileURLToPath(
  new URL('../../opentofu/dokploy-stack', import.meta.url),
);

/** The Postgres password in the state of a host, as the module made it while its input was `database`. */
const stateWithPassword = {
  version: 4,
  terraform_version: '1.13.11',
  serial: 1,
  lineage: 'f15fa724-699e-4ef6-b4c9-13624723df8c',
  outputs: {},
  resources: [
    {
      mode: 'managed',
      type: 'random_password',
      name: 'postgres',
      provider: 'provider["registry.opentofu.org/hashicorp/random"]',
      instances: [
        {
          index_key: 0,
          schema_version: 3,
          attributes: {
            bcrypt_hash: 'hash',
            id: 'none',
            keepers: null,
            length: 32,
            lower: true,
            min_lower: 0,
            min_numeric: 0,
            min_special: 0,
            min_upper: 0,
            number: true,
            numeric: true,
            override_special: null,
            result: 'abcdefghijklmnopqrstuvwxyz012345',
            special: false,
            upper: true,
          },
        },
      ],
    },
  ],
};

test(
  'the dokploy-stack module is formatted, validates, passes its tofu tests and keeps the Postgres password that a host has in its state',
  { skip: tofuOnPath ? false : 'tofu is not on PATH' },
  async () => {
    await using folder = await new TemporaryFiles().directory(
      'zukhruf-dokploy-stack-',
    );
    const copy = join(folder.path, 'dokploy-stack');
    await cp(moduleFolder, copy, {
      recursive: true,
      filter: (source) => !source.includes('.terraform'),
    });

    // Each step needs the one before it (init before validate and test), so
    // the steps run in order in one test and the first failure stops them.
    const tofu = async (...args: string[]) => {
      const run = await new Command('tofu', args, {
        env: process.env,
        clock: globalThis,
        cwd: copy,
      }).run();

      assert.equal(
        run.exitCode,
        0,
        `tofu ${args.join(' ')}\n${run.stdout}${run.stderr}`,
      );
    };
    await tofu('fmt', '-check', '-diff', '-recursive');
    await tofu('init', '-input=false', '-no-color');
    await tofu('validate', '-no-color');
    await tofu('test', '-no-color');

    // tofu test cannot start from a state. The target needs no Dokploy, and
    // -detailed-exitcode exits 2 for a plan that changes the password.
    await writeFile(
      join(copy, 'terraform.tfstate'),
      JSON.stringify(stateWithPassword),
    );
    await tofu(
      'plan',
      '-input=false',
      '-no-color',
      '-detailed-exitcode',
      '-target=random_password.postgres',
      '-var=name=acme',
      '-var=description=acme',
      '-var=app=backend',
      '-var=compose_file=services: {}',
      '-var=postgres_password=true',
    );
  },
);

/** A host whose whole env is sensitive, as the output of a module can be. */
const sensitiveHost = `
terraform {
  required_providers {
    dokploy = {
      source = "registry.terraform.io/ahmedali6/dokploy"
    }
  }
}

variable "env" {
  type      = map(string)
  sensitive = true
  default   = { TOKEN = "s3cret" }
}

module "stack" {
  source       = "../dokploy-stack"
  name         = "acme"
  description  = "acme"
  app          = "backend"
  compose_file = "services: { backend: { environment: { KEY: '$$\{MISSING_KEY}' } } }"
  env          = var.env
}
`;

test(
  'a refused plan names the missing key when the env of the host is sensitive',
  { skip: tofuOnPath ? false : 'tofu is not on PATH' },
  async () => {
    await using folder = await new TemporaryFiles().directory(
      'zukhruf-dokploy-stack-',
    );
    const host = join(folder.path, 'host');
    await cp(moduleFolder, join(folder.path, 'dokploy-stack'), {
      recursive: true,
      filter: (source) => !source.includes('.terraform'),
    });
    await mkdir(host);
    await writeFile(join(host, 'main.tf'), sensitiveHost);
    // expect_failures cannot read a message, so the run fails and prints it.
    await writeFile(
      join(host, 'host.tftest.hcl'),
      'mock_provider "dokploy" {}\nmock_provider "random" {}\nrun "refused" {\n  command = plan\n}\n',
    );
    const tofu = (...args: string[]) =>
      new Command('tofu', args, {
        env: process.env,
        clock: globalThis,
        cwd: host,
      }).run();
    const init = await tofu('init', '-input=false', '-no-color');
    assert.equal(init.exitCode, 0, `${init.stdout}${init.stderr}`);

    const run = await tofu('test', '-no-color');

    assert.equal(run.exitCode, 1);
    const output = `${run.stdout}${run.stderr}`;
    assert.match(output, /The compose names MISSING_KEY,/);
    assert.doesNotMatch(output, /refers to sensitive values|s3cret/);
  },
);
