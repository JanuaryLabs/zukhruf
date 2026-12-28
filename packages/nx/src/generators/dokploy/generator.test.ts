import assert from 'node:assert/strict';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  type NxJsonConfiguration,
  type Tree,
  parseJson,
  readJson,
  writeJson,
} from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { readComposeConfig } from '../../testing/compose-config.ts';
import { readKeys, readWorkflow } from '../../testing/generated-json.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import { captureLogs } from '../../testing/logger.ts';
import { tofuOnPath } from '../../testing/tofu.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import pairGenerator from '../pair/generator.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import { stackModuleSource } from './files.ts';
import dokployGenerator, { type DokployOptions } from './generator.ts';

const production = 'infra/src/environments/production';
const stackModule = fileURLToPath(
  new URL('../../../opentofu/dokploy-stack', import.meta.url),
);

/** A workspace with a node-app in apps/backend and, given `database`, a Prisma package there. */
async function workspace(database?: string): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  if (database !== undefined) {
    await prismaGenerator(tree, {
      directory: database,
      backend: 'apps/backend',
    });
  }
  return tree;
}

const read = (tree: Tree, path: string) => tree.read(path, 'utf-8') ?? '';

/** The env map of the module call, with acme.example.com as the host and otlp.example.com as the collector. */
function productionEnv(tree: Tree): Record<string, string> {
  const [, map = ''] =
    /^ {2}env = \{\n([\s\S]*?)^ {2}\}/m.exec(
      read(tree, `${production}/main.tf`),
    ) ?? [];
  return Object.fromEntries(
    map
      .replaceAll('= local.host', '= "${local.host}"')
      .replaceAll('${local.host}', 'acme.example.com')
      .replace(
        '= var.otel_exporter_otlp_endpoint',
        '= "https://otlp.example.com"',
      )
      .matchAll(/^ {4}(\w+) += "(.*)"$/gm)
      .map(([, key = '', value = '']) => [key, value]),
  );
}

/** What TF_ENV of deploy.yml is on GitHub, with the name of each secret and variable as its value. */
function readTfEnv(tree: Tree): unknown {
  return parseJson(
    read(tree, '.github/workflows/deploy.yml')
      .replace(/^[\s\S]*TF_ENV: >-\n/, '')
      .replace(/\n\n[\s\S]*$/, '')
      .replaceAll(/\$\{\{ toJSON\((?:secrets|vars)\.(\w+)\) \}\}/g, '"$1"'),
  );
}

interface ComposeConfig {
  services?: Record<string, Record<string, unknown>>;
  networks?: Record<string, { name: string; external?: boolean }>;
}

/** What Docker Compose reads from the compose.yml of the tree, beside a .env of its own. */
async function composeConfig(
  tree: Tree,
  env: string,
  signal: AbortSignal,
): Promise<{ config: ComposeConfig; stderr: string }> {
  const { root, json, stderr } = await readComposeConfig(
    { 'compose.yml': read(tree, 'compose.yml'), '.env': env },
    signal,
  );
  return {
    config: parseJson<ComposeConfig>(json.replaceAll(root, '<root>')),
    stderr,
  };
}

const hosts = {
  dns: { host: 'acme.example.com' },
  sslip: {},
} as const;

void test.each(Object.entries(hosts), ([hostMode, hostOptions]) =>
  test.each([true, false], (postgres) =>
    test.each([true, false], (registry) =>
      test(`host ${hostMode}, postgres ${postgres ? 'on' : 'off'}, private registry ${registry ? 'on' : 'off'}`, async () => {
        const tree = await workspace(postgres ? 'packages/db' : undefined);
        const options: DokployOptions = {
          api: 'apps/backend',
          owner: 'Acme-Org',
          ...hostOptions,
          ...(postgres ? { database: 'packages/db' } : {}),
          ...(registry ? { registryUser: 'octocat' } : {}),
        };

        await dokployGenerator(tree, options);

        const versions = read(tree, `${production}/versions.tf`);
        const lock = read(tree, `${production}/.terraform.lock.hcl`);
        assert.match(
          versions,
          /source {2}= "registry\.terraform\.io\/ahmedali6\/dokploy"/,
        );
        assert.match(versions, /source {2}= "hetznercloud\/hcloud"/);
        // The module requires random even without a database.
        assert.match(versions, /source {2}= "hashicorp\/random"/);
        assert.match(
          lock,
          /provider "registry\.opentofu\.org\/hashicorp\/random"/,
        );
        assert.match(
          lock,
          /provider "registry\.terraform\.io\/ahmedali6\/dokploy"/,
        );
        assert.match(
          lock,
          /provider "registry\.opentofu\.org\/hetznercloud\/hcloud"/,
        );

        assert.ok(!tree.exists('infra/compose.dokploy.yml'));

        const main = read(tree, `${production}/main.tf`);
        assert.match(main, /^module "stack" \{$/m);
        assert.match(
          main,
          /^ {2}compose_file = file\("\$\{path\.module\}\/\.\.\/\.\.\/\.\.\/\.\.\/compose\.yml"\)$/m,
        );
        assert.deepEqual(productionEnv(tree), {
          COMPOSE_PROFILES: postgres ? 'backend,database,migrate' : 'backend',
          BACKEND_IMAGE: 'ghcr.io/acme-org/acme-backend:latest',
          BACKEND_ENV_FILE: '.env',
          ...(postgres
            ? {
                MIGRATE_IMAGE: 'ghcr.io/acme-org/acme-migrate:latest',
                MIGRATE_REQUIRED: 'true',
              }
            : {}),
          TRAEFIK_NETWORK: 'dokploy-network',
          TRAEFIK_NETWORK_EXTERNAL: 'true',
          PUBLIC_HOST: 'acme.example.com',
          // CORS and better-auth trust the public origin in production.
          ALLOWED_ORIGINS: 'https://acme.example.com',
          DEPLOYMENT_ENVIRONMENT: 'production',
          OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example.com',
        });
        assert.equal(/^ {2}postgres_password = true$/m.test(main), postgres);
        assert.equal(
          /^ {2}registry {5}= \{ username = "octocat", password = var\.ghcr_pull_token \}$/m.test(
            main,
          ),
          registry,
        );
        assert.doesNotMatch(main, /^resource /m);

        const dns = read(tree, `${production}/dns.tf`);
        const providers = read(tree, `${production}/providers.tf`);
        assert.match(
          dns,
          /data "hcloud_server" "dokploy" \{\n {2}name = "limerence-dokploy"/,
        );
        assert.equal(/hcloud_zone_rrset/.test(dns), hostMode === 'dns');
        assert.match(
          providers,
          hostMode === 'dns'
            ? /host {9}= "acme\.example\.com"/
            : /host {9}= "acme\.\$\{data\.hcloud_server\.dokploy\.ipv4_address\}\.sslip\.io"/,
        );

        assert.ok(!tree.exists(`${production}/registry.tf`));
        const variables = read(tree, `${production}/variables.tf`);
        assert.equal(/variable "ghcr_pull_token"/.test(variables), registry);
        assert.equal(
          variables.includes(
            '= !contains(["", "null"], var.ghcr_pull_token)\n',
          ),
          registry,
        );
        const envExample = read(tree, 'infra/.env.example');
        assert.match(envExample, /^TF_VAR_otel_exporter_otlp_endpoint=$/m);
        assert.match(
          envExample,
          /^TF_VAR_dokploy_api_key=\$\{DOKPLOY_API_KEY\}$/m,
        );
        assert.equal(
          /^TF_VAR_ghcr_pull_token=\$\{GHCR_PULL_TOKEN\}$/m.test(envExample),
          registry,
        );

        const deploy = read(tree, '.github/workflows/deploy.yml');
        assert.match(
          deploy,
          /- image: acme-backend\n {12}dockerfile: apps\/backend\/Dockerfile/,
        );
        assert.equal(
          /- image: acme-migrate\n {12}dockerfile: packages\/db\/Dockerfile\.migration/.test(
            deploy,
          ),
          postgres,
        );
        assert.equal(
          /"TF_VAR_ghcr_pull_token": \$\{\{ toJSON\(secrets\.GHCR_PULL_TOKEN\) \}\}/.test(
            deploy,
          ),
          registry,
        );
        assert.deepEqual(readTfEnv(tree), {
          ...(registry ? { TF_VAR_ghcr_pull_token: 'GHCR_PULL_TOKEN' } : {}),
          TF_VAR_otel_exporter_otlp_endpoint: 'OTEL_EXPORTER_OTLP_ENDPOINT',
        });
      }),
    ),
  ),
);

test(
  'a plan stops while the endpoint of the telemetry is not a URL, and names the repository variable to set',
  {
    skip: tofuOnPath ? false : 'tofu is not on PATH',
  },
  async () => {
    const tree = await workspace();
    await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    // With no provider and no module, the plan needs no init and no network.
    await writeFile(
      join(folder.path, 'variables.tf'),
      read(tree, `${production}/variables.tf`),
    );
    const plan = (endpoint: Record<string, string>) =>
      new Command('tofu', ['plan', '-input=false', '-no-color'], {
        env: { ...process.env, TF_VAR_dokploy_api_key: 'key', ...endpoint },
        clock: globalThis,
        cwd: folder.path,
      }).run();
    const variable = 'TF_VAR_otel_exporter_otlp_endpoint';

    const missing = await plan({});
    const empty = await plan({ [variable]: '' });
    // toJSON() of a repository variable that is not set.
    const nothing = await plan({ [variable]: 'null' });
    const noHost = await plan({ [variable]: 'https://' });
    const onlyPort = await plan({ [variable]: 'https://:4318' });
    const space = await plan({ [variable]: 'https:// otlp.example.com' });
    const noScheme = await plan({ [variable]: 'otlp.example.com:4318' });
    const set = await plan({ [variable]: 'https://otlp.example.com' });
    const port = await plan({ [variable]: 'http://collector:4318/v1' });

    assert.equal(missing.exitCode, 1);
    assert.match(
      missing.stderr,
      /variable "otel_exporter_otlp_endpoint" is not set, and\s+has no default value/,
    );
    for (const refused of [empty, nothing, noHost, onlyPort, space, noScheme]) {
      assert.equal(refused.exitCode, 1);
      assert.match(
        refused.stderr,
        /set the repository variable\s+OTEL_EXPORTER_OTLP_ENDPOINT/,
      );
    }
    assert.equal(set.exitCode, 0, set.stderr);
    assert.equal(port.exitCode, 0, port.stderr);
  },
);

test(
  'a plan stops while the GHCR pull token is empty or the text null, and names the secret to set',
  {
    skip: tofuOnPath ? false : 'tofu is not on PATH',
  },
  async () => {
    const tree = await workspace();
    await dokployGenerator(tree, {
      api: 'apps/backend',
      owner: 'acme',
      registryUser: 'octocat',
    });
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    await writeFile(
      join(folder.path, 'variables.tf'),
      read(tree, `${production}/variables.tf`),
    );
    const plan = (token: string) =>
      new Command('tofu', ['plan', '-input=false', '-no-color'], {
        env: {
          ...process.env,
          TF_VAR_dokploy_api_key: 'key',
          TF_VAR_otel_exporter_otlp_endpoint: 'https://otlp.example.com',
          TF_VAR_ghcr_pull_token: token,
        },
        clock: globalThis,
        cwd: folder.path,
      }).run();

    const empty = await plan('');
    // toJSON() of a secret that is not set.
    const nothing = await plan('null');
    const set = await plan('ghp_abc123');

    for (const refused of [empty, nothing]) {
      assert.equal(refused.exitCode, 1);
      assert.match(
        refused.stderr,
        /The GHCR pull token is not set: set the GHCR_PULL_TOKEN\s+secret\./,
      );
    }
    assert.equal(set.exitCode, 0, set.stderr);
  },
);

test('the deploy workflow is built from the actions of zukhruf and checks the sha only after a new image', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  const deploy = read(tree, '.github/workflows/deploy.yml');
  assert.match(
    deploy,
    /uses: JanuaryLabs\/zukhruf\/\.github\/workflows\/tofu-apply\.yml@main\n/,
  );
  assert.match(
    deploy,
    /stack: infra\n {6}environment: production\n {6}state_file: infra\/src\/terraform\.tfstate/,
  );
  assert.match(
    deploy,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/dokploy-deploy@main/,
  );
  assert.match(
    deploy,
    /compose-id: \$\{\{ fromJSON\(needs\.infra\.outputs\.outputs\)\.compose_id \}\}/,
  );
  assert.match(
    deploy,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/wait-for-health@main/,
  );
  assert.match(
    deploy,
    /url: https:\/\/\$\{\{ fromJSON\(needs\.infra\.outputs\.outputs\)\.host \}\}\/api\/healthz/,
  );
  assert.match(
    deploy,
    /sha: \$\{\{ case\(needs\.promote\.result == 'success', env\.SHA, ''\) \}\}/,
  );
  assert.match(
    deploy,
    /needs\.promote\.result == 'success' \|\| needs\.infra\.outputs\.changed == 'true' \|\| needs\.gate\.outputs\.infra == 'true'/,
  );
  assert.match(
    deploy,
    /concurrency:\n {2}group: deploy\n {2}cancel-in-progress: false\n {2}queue: max/,
  );
  assert.match(
    deploy,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/tested-commit@main/,
  );
  assert.match(
    deploy,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/affected-range@main\n {8}with:\n {10}workflow-id: deploy\.yml\n {10}last-successful-event: workflow_run/,
  );
  assert.match(
    deploy,
    /id: infra\n {8}uses: JanuaryLabs\/zukhruf\/\.github\/actions\/affected-projects@main\n {8}with:\n {10}projects: '@acme\/infra'/,
  );
  assert.match(
    deploy,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/ghcr-image@main\n {8}with:\n {10}image: \$\{\{ matrix\.image \}\}\n {10}dockerfile: \$\{\{ matrix\.dockerfile \}\}\n {10}sha: \$\{\{ env\.SHA \}\}\n {10}build-args: BUILD_SHA=\$\{\{ env\.SHA \}\}/,
  );
  assert.match(
    deploy,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/ghcr-promote@main\n {8}with:\n {10}image: \$\{\{ matrix\.image \}\}\n {10}from: \$\{\{ env\.SHA \}\}/,
  );
  assert.match(
    read(tree, `${production}/outputs.tf`),
    /output "compose_id"[\s\S]*output "host"/,
  );
});

test('the deploy gate compares the tested commit with main as it is when the run starts', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.match(
    read(tree, '.github/workflows/deploy.yml'),
    /- name: Checkout main\n {8}uses: actions\/checkout@v7\n {8}with:\n {10}ref: main\n/,
  );
});

test('a deploy run that main moved past cancels itself, so it is never the base of the next deploy', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  const deploy = read(tree, '.github/workflows/deploy.yml');
  assert.match(
    deploy,
    /id: tested\n {8}uses: JanuaryLabs\/zukhruf\/\.github\/actions\/tested-commit@main\n\n(?: {6}#.*\n)* {6}- name: .*\n {8}if: steps\.tested\.outputs\.current == 'false'\n {8}env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n {10}RUN_ID: \$\{\{ github\.run_id \}\}\n {8}run: gh run cancel "\$RUN_ID"\n/,
  );
  assert.match(
    deploy,
    /\n {2}gate:\n(?: {4}.*\n)*? {4}permissions:\n {6}actions: write\n {6}contents: read\n/,
  );
});

test('a new image follows a change of each project that the Dockerfile builds and of the Prisma package', async () => {
  const tree = await workspace('packages/db');
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    database: 'packages/db',
  });

  assert.match(
    read(tree, '.github/workflows/deploy.yml'),
    /id: image\n {8}uses: JanuaryLabs\/zukhruf\/\.github\/actions\/affected-projects@main\n {8}with:\n {10}projects: '@acme\/backend @acme\/web @acme\/db'/,
  );
});

// The module refuses a plan whose compose has a ${NAME} that the env lacks.
test('compose.yml has no ${NAME} with no default that Dokploy does not write', async () => {
  const tree = await workspace('packages/db');

  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    database: 'packages/db',
  });

  const names = read(tree, 'compose.yml')
    .replaceAll('$$', '')
    .matchAll(/\$\{(\w+)\}/g)
    .map(([, name]) => name);
  assert.deepEqual([...new Set(names)], ['COMPOSE_PROJECT_NAME']);
});

test('each variable of the stack refuses an empty value', async () => {
  const tree = await workspace('packages/db');

  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    database: 'packages/db',
    registryUser: 'octocat',
  });

  const files = ['variables.tf', 'encryption.tf'].map((file) =>
    read(tree, `${production}/${file}`),
  );
  const variables = files.flatMap((file) => [
    ...file.matchAll(/^variable "([^"]+)" \{\n([\s\S]*?)^\}/gm),
  ]);
  // Each name, and whether its body has the condition.
  assert.deepEqual(
    variables.map(([, name = '', body = '']) => [
      name,
      new RegExp(
        `condition {5}= (?:length\\(var\\.${name}\\) > 0|!contains\\(\\["", "null"\\], var\\.${name}\\)|can\\(regex\\(".+", var\\.${name}\\)\\))$`,
        'm',
      ).test(body),
    ]),
    [
      ['dokploy_api_key', true],
      ['ghcr_pull_token', true],
      ['otel_exporter_otlp_endpoint', true],
      ['tf_encryption_passphrase', true],
    ],
  );
});

test('the endpoint of the telemetry is a host name or an IP address, with an optional user, port of digits and path', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.ok(
    read(tree, `${production}/variables.tf`).includes(
      String.raw`can(regex("^https?://([^[:space:]/?#@]*@)?(\\[[0-9A-Fa-f:.]+\\]|[^][:space:]/:?#@[]+)(:[0-9]{1,5})?([/?#][^[:space:]]*)?$", var.otel_exporter_otlp_endpoint))`,
    ),
  );
});

test('the GHCR owner is lowercase', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'Phi-Science' });

  assert.match(
    read(tree, `${production}/main.tf`),
    /"ghcr\.io\/phi-science\/acme-backend:latest"/,
  );
});

test('a host and a zone give the record name in the zone', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    host: 'app.eu.example.com',
    zone: 'example.com',
  });

  const dns = read(tree, `${production}/dns.tf`);
  assert.match(dns, /zone = "example\.com"\n {2}name = "app\.eu"/);
});

test('the dokploy host, the server and the name are options', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    name: 'shop',
    dokployHost: 'https://panel.example.com/api',
    server: 'box-1',
  });

  assert.match(
    read(tree, `${production}/providers.tf`),
    /dokploy_host = "https:\/\/panel\.example\.com\/api"/,
  );
  assert.match(read(tree, `${production}/dns.tf`), /name = "box-1"/);
  assert.match(read(tree, `${production}/main.tf`), /^ {2}name {9}= "shop"$/m);
  assert.match(
    read(tree, `${production}/main.tf`),
    /"ghcr\.io\/acme\/shop-backend:latest"/,
  );
  assert.match(
    read(tree, 'compose.yml'),
    /traefik\.http\.routers\.shop-websecure/,
  );
  assert.match(
    read(tree, `${production}/encryption.tf`),
    /key_provider "pbkdf2" "shop"/,
  );
});

test('the infra project gets its targets from @zukhruf/nx/opentofu, listed after @zukhruf/nx/format', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  const { plugins } = readJson<NxJsonConfiguration>(tree, 'nx.json');
  const names = (plugins ?? []).map((entry) =>
    typeof entry === 'string' ? entry : entry.plugin,
  );
  assert.equal(
    names.indexOf('@zukhruf/nx/opentofu'),
    names.indexOf('@zukhruf/nx/format') + 1,
  );
  assert.equal(readKeys(tree, 'infra/project.json').name, '@acme/infra');
  assert.match(
    read(tree, '.prettierignore'),
    /^\.terraform\ntfplan\ninfra\/src\/terraform\.tfstate$/m,
  );
  assert.match(
    read(tree, `${production}/backend.tf`),
    /path = "\.\.\/\.\.\/terraform\.tfstate"/,
  );
});

test('Nx ignores the state that the apply workflow commits, so the commit does not make the infra project affected', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.equal(read(tree, '.nxignore'), 'infra/src/terraform.tfstate\n');
});

test('the build context leaves out the provider caches of tofu init, the state with its backups, tfvars and the saved plan, and the .dockerignore of node-app keeps its lines', async () => {
  const tree = await workspace();
  const before = read(tree, '.dockerignore');

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.ok(before.length > 0, 'node-app writes a .dockerignore');
  assert.equal(
    read(tree, '.dockerignore'),
    `${before}**/.terraform\n**/*.tfstate\n**/*.tfstate.*\n**/*.tfvars\n**/*.tfvars.json\n**/tfplan\n`,
  );
});

test('an existing .nxignore keeps its lines, and a second run adds the state once', async () => {
  const tree = await workspace();
  tree.write('.nxignore', '# vendored\nvendor/**');
  const options: DokployOptions = { api: 'apps/backend', owner: 'acme' };

  await dokployGenerator(tree, options);
  await dokployGenerator(tree, options);

  assert.equal(
    read(tree, '.nxignore'),
    '# vendored\nvendor/**\ninfra/src/terraform.tfstate\n',
  );
});

test('a second run changes nothing', async () => {
  const tree = await workspace('packages/db');
  const options: DokployOptions = {
    api: 'apps/backend',
    owner: 'acme',
    database: 'packages/db',
    registryUser: 'octocat',
  };
  await dokployGenerator(tree, options);
  const firstRun = changes(tree);

  await dokployGenerator(tree, options);

  assert.deepEqual(changes(tree), firstRun);
});

test('a first run writes main.tf as a call of the dokploy-stack module at ref=main, with DEPLOYMENT_ENVIRONMENT production, the endpoint of the telemetry from its variable and the marker as the last line of env', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.match(
    read(tree, `${production}/main.tf`),
    /^module "stack" \{\n {2}source = "git::https:\/\/github\.com\/JanuaryLabs\/zukhruf\.git\/\/packages\/nx\/opentofu\/dokploy-stack\?ref=main"\n[\s\S]*\n {2}env = \{\n {4}COMPOSE_PROFILES {9}= "backend"\n(?: {4}[A-Z_]+ += .*\n)+ {4}# The environment on each log event of the app\.\n {4}DEPLOYMENT_ENVIRONMENT = "production"\n {4}# The OTLP collector that gets the logs, the spans and the metrics of the app\.\n {4}OTEL_EXPORTER_OTLP_ENDPOINT = var\.otel_exporter_otlp_endpoint\n {4}# Generators add env keys above this line\.\n {2}\}\n\}\n/m,
  );
  assert.match(
    read(tree, `${production}/outputs.tf`),
    /value {7}= module\.stack\.compose_id/,
  );
  assert.ok(!tree.exists(`${production}/moved.tf`));
});

test('a second run keeps each file of infra/ that the repo edited, and deletes none', async () => {
  const tree = await workspace();
  const options: DokployOptions = {
    api: 'apps/backend',
    owner: 'acme',
    registryUser: 'octocat',
  };
  await dokployGenerator(tree, options);
  const edited = {
    [`${production}/main.tf`]: 'module "stack" {}\n',
    [`${production}/variables.tf`]: 'variable "resend_api_key" {}\n',
    [`${production}/registry.tf`]: '# the repo kept a file of an older run\n',
    'infra/project.json': '{ "name": "@acme/delivery" }\n',
  };
  for (const [path, content] of Object.entries(edited)) {
    tree.write(path, content);
  }

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  for (const [path, content] of Object.entries(edited)) {
    assert.equal(read(tree, path), content, `${path} was rewritten`);
  }
});

void test.each([true, false], (postgres) =>
  test(`on a laptop ${postgres ? 'with' : 'without'} prisma Compose reads the same service of the app as before dokploy ran, with no warning`, async (t) => {
    const tree = await workspace(postgres ? 'packages/db' : undefined);
    const laptop = `${read(tree, '.env')}COMPOSE_PROJECT_NAME=acme\n`;
    const before = await composeConfig(tree, laptop, t.signal);

    await dokployGenerator(tree, {
      api: 'apps/backend',
      owner: 'acme',
      ...(postgres ? { database: 'packages/db' } : {}),
    });
    const after = await composeConfig(tree, laptop, t.signal);

    assert.match(read(tree, 'compose.yml'), /traefik\.enable=true/);
    assert.deepEqual(after.config, before.config);
    assert.ok(after.config.services?.['backend']);
    assert.equal(after.stderr, '');
  }),
);

void test.each([true, false], (postgres) =>
  test(`with the env of production ${postgres ? 'and prisma' : 'and no prisma'} Compose pulls the images, joins the network of Traefik and routes the public host to the app`, async (t) => {
    const tree = await workspace(postgres ? 'packages/db' : undefined);
    await dokployGenerator(tree, {
      api: 'apps/backend',
      owner: 'acme',
      ...(postgres ? { database: 'packages/db' } : {}),
    });
    // The module writes the password.
    const env = {
      ...productionEnv(tree),
      ...(postgres ? { POSTGRES_PASSWORD: 's3cret' } : {}),
    };

    const { config, stderr } = await composeConfig(
      tree,
      Object.entries(env)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
      t.signal,
    );

    assert.equal(stderr, '');
    const services = config.services ?? {};
    assert.deepEqual(
      Object.keys(services).toSorted(),
      postgres ? ['backend', 'database', 'migrate'] : ['backend'],
    );
    const { backend = {}, migrate } = services;
    assert.equal(backend['build'], undefined);
    assert.equal(backend['image'], 'ghcr.io/acme/acme-backend:latest');
    assert.equal(backend['pull_policy'], 'always');
    assert.deepEqual(backend['networks'], { default: null, traefik: null });
    assert.deepEqual(backend['labels'], {
      'traefik.enable': 'true',
      'traefik.docker.network': 'dokploy-network',
      'traefik.http.routers.acme-web.rule': 'Host(`acme.example.com`)',
      'traefik.http.routers.acme-web.entrypoints': 'web',
      'traefik.http.routers.acme-web.middlewares': 'redirect-to-https@file',
      'traefik.http.routers.acme-web.service': 'acme',
      'traefik.http.routers.acme-websecure.rule': 'Host(`acme.example.com`)',
      'traefik.http.routers.acme-websecure.entrypoints': 'websecure',
      'traefik.http.routers.acme-websecure.tls.certresolver': 'letsencrypt',
      'traefik.http.routers.acme-websecure.service': 'acme',
      'traefik.http.services.acme.loadbalancer.server.port': '3000',
    });
    assert.partialDeepStrictEqual(config.networks?.['traefik'], {
      name: 'dokploy-network',
      external: true,
    });
    assert.partialDeepStrictEqual(backend['environment'], {
      ALLOWED_ORIGINS: 'https://acme.example.com',
      DEPLOYMENT_ENVIRONMENT: 'production',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example.com',
    });
    if (!postgres) return;
    const url = 'postgresql://postgres:s3cret@database:5432/acme';
    assert.partialDeepStrictEqual(backend, {
      environment: { CONNECTION_STRING: url },
      depends_on: {
        migrate: {
          condition: 'service_completed_successfully',
          required: true,
        },
      },
    });
    assert.partialDeepStrictEqual(migrate, {
      image: 'ghcr.io/acme/acme-migrate:latest',
      pull_policy: 'always',
      environment: { CONNECTION_STRING: url },
    });
    assert.equal(migrate?.['build'], undefined);
  }),
);

test('the route goes into the compose.yml of a person, whose comments, networks and labels of the app stay, and a second run changes nothing', async (t) => {
  const tree = await workspace();
  tree.write(
    'compose.yml',
    `${read(tree, 'compose.yml').replace(
      '\n  backend:\n',
      '\n  backend: # ours\n    labels:\n      - team=core\n    networks: [edge]\n',
    )}
# Our networks.
networks:
  edge: {}
`,
  );
  const options: DokployOptions = { api: 'apps/backend', owner: 'acme' };

  await dokployGenerator(tree, options);
  const written = read(tree, 'compose.yml');
  await dokployGenerator(tree, options);

  assert.match(written, /^ {2}backend:\s+# ours$/m);
  assert.match(
    written,
    /^# Our networks\.\nnetworks:\n {2}edge: \{\}\n {2}traefik:\n {4}external: \$\{TRAEFIK_NETWORK_EXTERNAL:-false\}\n {4}name: \$\{TRAEFIK_NETWORK:-\$\{COMPOSE_PROJECT_NAME\}_traefik\}$/m,
  );
  assert.equal(read(tree, 'compose.yml'), written);
  const { config } = await composeConfig(
    tree,
    'COMPOSE_PROFILES=backend\nBACKEND_IMAGE=app\n',
    t.signal,
  );
  assert.partialDeepStrictEqual(config.services?.['backend'], {
    labels: { team: 'core', 'traefik.enable': 'true' },
    networks: { edge: null, traefik: null },
  });
});

test('a switch of --bundler keeps the route of the app', async () => {
  const tree = await workspace();
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  const expected = generatorTree();
  await nodeAppGenerator(expected, {
    directory: 'apps/backend',
    bundler: 'none',
  });
  await dokployGenerator(expected, { api: 'apps/backend', owner: 'acme' });

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  assert.match(read(tree, 'compose.yml'), /traefik\.enable=true/);
  assert.equal(read(tree, 'compose.yml'), read(expected, 'compose.yml'));
});

void test.each(
  [
    ['no compose.yml', () => undefined],
    [
      'a service of the app that a person wrote',
      () => 'services:\n  backend:\n    image: ours\n',
    ],
    [
      'no part for an image',
      (compose: string) =>
        compose.replace(
          / {2}# Part of backend while BACKEND_IMAGE names[\s\S]*?\n(?=\n)/,
          '',
        ),
    ],
  ] as const,
  ([state, make]) =>
    test(`a workspace with ${state} stops the generator, and nothing is written`, async () => {
      const tree = await workspace();
      const own = make(read(tree, 'compose.yml'));
      if (own === undefined) tree.delete('compose.yml');
      else tree.write('compose.yml', own);

      await assert.rejects(
        dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' }),
        {
          message:
            'compose.yml has no service backend with the part backend-build-off, as node-app writes it for apps/backend, so production has nothing to run. Run @zukhruf/nx:node-app apps/backend first. It keeps a service backend that is there, so give one of your own another name before.',
        },
      );

      assert.ok(!tree.exists('infra/project.json'));
    }),
);

test('a db package that the backend does not wait for stops the generator', async () => {
  const tree = await workspace();
  await prismaGenerator(tree, { directory: 'packages/db' });
  const options: DokployOptions = {
    api: 'apps/backend',
    owner: 'acme',
    database: 'packages/db',
  };

  await assert.rejects(dokployGenerator(tree, options), {
    message:
      'The service backend of compose.yml does not wait for a service migrate that builds packages/db/Dockerfile.migration, as prisma writes it. Run @zukhruf/nx:prisma packages/db --backend apps/backend first.',
  });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await dokployGenerator(tree, options);
});

void test.each(
  [
    ['labels', '    labels:\n      - team=core\n'],
    ['networks', '    networks: [edge]\n'],
  ] as const,
  ([key, own]) =>
    test(`${key} that a person gave the part of production stop the generator`, async () => {
      const tree = await workspace();
      const compose = read(tree, 'compose.yml').replace(
        / {4}pull_policy: always\n/,
        (line) => `${line}${own}`,
      );
      tree.write('compose.yml', compose);

      await assert.rejects(
        dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' }),
        {
          message: `The ${key} of the service backend-build-off in compose.yml are not the ones that dokploy writes. Delete those that an earlier run wrote, with another --name or port, move only your own to the service backend, where Compose adds them to those of the part, and run @zukhruf/nx:dokploy again.`,
        },
      );

      assert.equal(read(tree, 'compose.yml'), compose);
    }),
);

test('labels of an earlier run with another port stop the generator, and deleting them gives the new port', async () => {
  const tree = await workspace();
  const options: DokployOptions = { api: 'apps/backend', owner: 'acme' };
  await dokployGenerator(tree, options);
  tree.write(
    'apps/backend/.env.example',
    read(tree, 'apps/backend/.env.example').replace('PORT=3000', 'PORT=4555'),
  );

  await assert.rejects(
    dokployGenerator(tree, options),
    /Delete those that an earlier run wrote, with another --name or port/,
  );
  tree.write(
    'compose.yml',
    read(tree, 'compose.yml').replace(/ {4}labels:\n(?: {6}- .*\n)+/, ''),
  );
  await dokployGenerator(tree, options);

  assert.deepEqual(
    read(tree, 'compose.yml').match(/loadbalancer\.server\.port=\d+/g),
    ['loadbalancer.server.port=4555'],
  );
});

test('a second app stops the generator, because the routers of the stack are those of the first', async () => {
  const tree = await workspace();
  await nodeAppGenerator(tree, { directory: 'apps/admin' });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  const compose = read(tree, 'compose.yml');

  await assert.rejects(
    dokployGenerator(tree, { api: 'apps/admin', owner: 'acme' }),
    {
      message:
        'The service backend-build-off in compose.yml already has the Traefik routers of the stack acme, and one stack has one public app. To make admin the public one, delete the labels of backend-build-off, and infra/src/environments/production/main.tf and .github/workflows/deploy.yml, which name the first app, then run @zukhruf/nx:dokploy again.',
    },
  );

  assert.equal(read(tree, 'compose.yml'), compose);
});

test('the routers of a stack whose name only starts the same do not stop the generator', async () => {
  const tree = await workspace();
  tree.write(
    'compose.yml',
    read(tree, 'compose.yml').replace(
      'services:\n',
      'services:\n  shop:\n    image: ours\n    labels:\n      traefik.http.routers.acme-web-web.rule: Host(`shop`)\n',
    ),
  );

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.match(read(tree, 'compose.yml'), /routers\.acme-web\.rule/);
});

test('an app of a database with no --database gets one next step, until its URL is in the env of production', async () => {
  const tree = await workspace('packages/db');
  const options: DokployOptions = { api: 'apps/backend', owner: 'acme' };

  const { warn } = await captureLogs(() => dokployGenerator(tree, options));
  tree.write(
    `${production}/main.tf`,
    read(tree, `${production}/main.tf`).replace(
      '  env = {\n',
      '  env = {\n    BACKEND_CONNECTION_STRING = var.database_url\n',
    ),
  );
  const second = await captureLogs(() => dokployGenerator(tree, options));

  assert.deepEqual(warn, [
    [
      `The service backend of compose.yml needs a database, and this production runs none: for a database that runs elsewhere, add BACKEND_CONNECTION_STRING to env in ${production}/main.tf, or, to run the services database and migrate, delete ${production}/main.tf and .github/workflows/deploy.yml and run @zukhruf/nx:dokploy again with --database <root of the db package>.`,
    ],
  ]);
  assert.deepEqual(second.warn, []);
});

void test.each([true, false], (postgres) =>
  test(`an app ${postgres ? 'with its --database' : 'with no database'} gets no next step`, async () => {
    const tree = await workspace(postgres ? 'packages/db' : undefined);

    const { warn } = await captureLogs(() =>
      dokployGenerator(tree, {
        api: 'apps/backend',
        owner: 'acme',
        ...(postgres ? { database: 'packages/db' } : {}),
      }),
    );

    assert.deepEqual(warn, []);
  }),
);

void test.each(
  [
    ['no module of main.tf sets', ''],
    [
      'only another module of main.tf sets',
      '\nmodule "worker" {\n  source = "./worker"\n\n  env = {\n    OTEL_EXPORTER_OTLP_ENDPOINT = "https://worker.example.com"\n  }\n}\n',
    ],
  ] as const,
  ([state, otherModule]) =>
    test(`a rerun keeps a production whose endpoint ${state}, and a next step gives each line to add`, async () => {
      const tree = await workspace();
      const options: DokployOptions = { api: 'apps/backend', owner: 'acme' };
      await dokployGenerator(tree, options);
      const own = `${read(tree, `${production}/main.tf`).replace(/^ +OTEL_EXPORTER_OTLP_ENDPOINT = .*\n/m, '')}${otherModule}`;
      tree.write(`${production}/main.tf`, own);

      const { warn } = await captureLogs(() => dokployGenerator(tree, options));

      assert.equal(read(tree, `${production}/main.tf`), own);
      assert.deepEqual(warn, [
        [
          `The backend requires OTEL_EXPORTER_OTLP_ENDPOINT, and module "stack" of ${production}/main.tf does not set it, so the backend stops at its start in production. By hand: declare variable "otel_exporter_otlp_endpoint" with no default in variables.tf if it is not there, add OTEL_EXPORTER_OTLP_ENDPOINT = var.otel_exporter_otlp_endpoint to the env of module "stack", add "TF_VAR_otel_exporter_otlp_endpoint": \${{ toJSON(vars.OTEL_EXPORTER_OTLP_ENDPOINT) }} to the JSON of TF_ENV in .github/workflows/deploy.yml, and set that repository variable.`,
        ],
      ]);
    }),
);

test('a rerun with no --database keeps a production that has one, with no next step', async () => {
  const tree = await workspace('packages/db');
  const options: DokployOptions = { api: 'apps/backend', owner: 'acme' };
  await dokployGenerator(tree, { ...options, database: 'packages/db' });

  const { warn } = await captureLogs(() => dokployGenerator(tree, options));

  assert.deepEqual(warn, []);
});

void test.each(
  [
    ['backend', '', undefined],
    ['migrate', '', undefined],
    ['backend', '    environment:\n      CONNECTION_STRING:\n', undefined],
    ['migrate', '    environment:\n      - CONNECTION_STRING\n', undefined],
    [
      'migrate',
      '    environment:\n      - CONNECTION_STRING=postgresql://ours\n',
      'passes',
    ],
  ] as const,
  ([service, environment, passes]) =>
    test(`--database ${passes ?? 'stops'} when ${service}-build-off has ${environment === '' ? 'no environment' : environment.trim().replaceAll(/\s+/g, ' ')}`, async () => {
      const tree = await workspace('packages/db');
      const compose = read(tree, 'compose.yml').replace(
        new RegExp(
          `(\\n {2}${service}-build-off:\\n(?: {4}.*\\n)*?) {4}environment:\\n {6}CONNECTION_STRING: .*\\n`,
        ),
        (_, start: string) => `${start}${environment}`,
      );
      assert.notEqual(compose, read(tree, 'compose.yml'));
      tree.write('compose.yml', compose);

      const run = dokployGenerator(tree, {
        api: 'apps/backend',
        owner: 'acme',
        database: 'packages/db',
      });

      if (passes !== undefined) {
        await run;
        return;
      }
      await assert.rejects(run, {
        message: `The service ${service}-build-off in compose.yml has no environment.CONNECTION_STRING with a value of its own, and the env of production has none, so the service would start with no URL. Give it the one of ${service}-build, then run @zukhruf/nx:dokploy again.`,
      });
      assert.equal(read(tree, 'compose.yml'), compose);
    }),
);

test('a CI workflow that is there stays', async () => {
  const tree = await workspace();
  tree.write('.github/workflows/check-and-test.yml', 'name: Check and test\n');

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.equal(
    read(tree, '.github/workflows/check-and-test.yml'),
    'name: Check and test\n',
  );
});

test('a deploy workflow that is there stays', async () => {
  const tree = await workspace();
  tree.write('.github/workflows/deploy.yml', 'name: Deploy\n');

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.equal(read(tree, '.github/workflows/deploy.yml'), 'name: Deploy\n');
});

test('a new zizmor config allows tags and the deploy that CI starts', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  const zizmor = read(tree, '.github/zizmor.yml');
  assert.match(
    zizmor,
    /unpinned-uses:\n {4}config:\n {6}policies:\n(?: {8}#.*\n)* {8}'\*': ref-pin/,
  );
  assert.match(
    zizmor,
    /dangerous-triggers:\n {4}ignore:\n(?: {6}#.*\n)* {6}- deploy\.yml/,
  );
});

test('a zizmor config that is there stays', async () => {
  const tree = await workspace();
  tree.write('.github/zizmor.yml', 'rules: {}\n');

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  assert.equal(read(tree, '.github/zizmor.yml'), 'rules: {}\n');
});

test('a new CI workflow checks the infra project with OpenTofu and audits the workflows', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  const ci = read(tree, '.github/workflows/check-and-test.yml');
  assert.match(ci, /^name: Check and test$/m);
  assert.match(
    ci,
    /id: tofu\n {8}background: true\n {8}uses: opentofu\/setup-opentofu@v2/,
  );
  assert.match(
    ci,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/setup-workspace@main/,
  );
  assert.match(
    ci,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/affected-range@main/,
  );
  assert.match(ci, /uses: zizmorcore\/zizmor-action@v0\.8\.1/);
  assert.match(
    ci,
    /\n {2}check-and-test:\n {4}runs-on: ubuntu-latest\n(?: {4}#.*\n)* {4}environment:\n {6}name: \$\{\{ github\.event_name == 'push' && 'nx-cache' \|\| '' \}\}\n {6}deployment: false\n {4}steps:\n/,
  );
  assert.match(
    ci,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/setup-workspace@main\n {8}with:\n {10}nx-cache-server: \$\{\{ vars\.NX_SELF_HOSTED_REMOTE_CACHE_SERVER \}\}\n {10}nx-cache-token: \$\{\{ secrets\.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN \}\}\n/,
  );
  // The deploy's gate job runs no Nx task, so the deploy reads no cache.
  assert.doesNotMatch(read(tree, '.github/workflows/deploy.yml'), /nx-cache/);
  assert.match(
    ci,
    /wait: tofu\n[\s\S]*npx nx affected -t lint typecheck test build\n/,
  );
});

test('a new deploy workflow starts on the CI workflow that the generator writes', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  const ci = readWorkflow(tree, '.github/workflows/check-and-test.yml');
  const deploy = readWorkflow(tree, '.github/workflows/deploy.yml');
  assert.equal(ci.name, 'Check and test');
  assert.deepEqual(deploy.on['workflow_run'], {
    workflows: [ci.name],
    types: ['completed'],
    branches: ['main'],
  });
});

test('an api that is not a node-app stops the generator', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {});
  writeJson(tree, 'apps/backend/package.json', { name: '@acme/backend' });

  await assert.rejects(
    dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' }),
    /apps\/backend has no Dockerfile, so it is not a node-app\. Run @zukhruf\/nx:node-app apps\/backend first\./,
  );
});

test('an api whose .env.example has no PORT stops the generator', async () => {
  const tree = await workspace();
  const example = 'apps/backend/.env.example';
  tree.write(example, read(tree, example).replace(/^PORT=\d+\n/m, ''));

  await assert.rejects(
    dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' }),
    {
      message:
        'apps/backend/.env.example has no line PORT=<number>, so the port of the server is not known. Add the line with the port that the server listens on.',
    },
  );
});

test('a database that is not a Prisma package stops the generator', async () => {
  const tree = await workspace();
  writeJson(tree, 'packages/db/package.json', { name: '@acme/db' });

  await assert.rejects(
    dokployGenerator(tree, {
      api: 'apps/backend',
      owner: 'acme',
      database: 'packages/db',
    }),
    /packages\/db has no Dockerfile\.migration, so it is not a Prisma package\./,
  );
});

// The consumer's @zukhruf/nx/opentofu format:check runs tofu fmt -check, so a
// .tf file that tofu fmt would rewrite fails a freshly generated repo. The
// content assertions above cannot see HCL alignment (#4657).

void test.each(Object.entries(hosts), ([hostMode, hostOptions]) =>
  test.each([true, false], (postgres) =>
    test.each([true, false], (registry) =>
      test(
        `tofu fmt would change no .tf file the generator writes for host ${hostMode}, postgres ${postgres ? 'on' : 'off'}, private registry ${registry ? 'on' : 'off'}`,
        { skip: tofuOnPath ? false : 'tofu is not on PATH' },
        async () => {
          const tree = await workspace(postgres ? 'packages/db' : undefined);
          await dokployGenerator(tree, {
            api: 'apps/backend',
            owner: 'Acme-Org',
            ...hostOptions,
            ...(postgres ? { database: 'packages/db' } : {}),
            ...(registry ? { registryUser: 'octocat' } : {}),
          });
          await using folder = await new TemporaryFiles().directory(
            'zukhruf-nx-',
          );
          for (const change of tree.listChanges()) {
            if (change.type === 'DELETE' || !change.path.endsWith('.tf')) {
              continue;
            }
            const path = join(folder.path, change.path);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, change.content ?? '');
          }

          const fmt = await new Command(
            'tofu',
            ['fmt', '-check', '-diff', '-recursive', folder.path],
            { env: process.env, clock: globalThis },
          ).run();

          assert.equal(
            fmt.exitCode,
            0,
            `host ${hostMode}, postgres ${String(postgres)}, registry ${String(registry)}: tofu fmt would rewrite\n${fmt.stdout}${fmt.stderr}`,
          );
        },
      ),
    ),
  ),
);

// The generated main.tf calls the module at ref=main; this points the call at
// the module of the checkout, so an input that the generator writes and the
// module does not have fails here, before a host's tofu init fetches main.
// -lockfile=readonly, as the typecheck target runs it, also proves that the
// written lock file has each provider that the module requires. Each case has
// its own folder, so the cases run at the same time.
void describe(
  'the generated infra of each host mode',
  { concurrency: true },
  () => {
    void test.each(Object.entries(hosts), ([hostMode, hostOptions]) =>
      test.each([true, false], (postgres) =>
        test.each([true, false], (registry) =>
          test(
            `the generated infra validates against the dokploy-stack module of the checkout for host ${hostMode}, postgres ${postgres ? 'on' : 'off'}, private registry ${registry ? 'on' : 'off'}`,
            { skip: tofuOnPath ? false : 'tofu is not on PATH' },
            async () => {
              await using folder = await new TemporaryFiles().directory(
                'zukhruf-nx-',
              );
              // OpenTofu's own plugin cache, shared by every case and run and by
              // the auth generator's copy of this test: a tofu init locks it
              // while it adds a provider, so another init waits and then reuses
              // it, and the providers download once (#6062, #7877).
              const pluginCache = join(tmpdir(), 'zukhruf-nx-tofu-plugins');
              await mkdir(pluginCache, { recursive: true });
              const tree = await workspace(
                postgres ? 'packages/db' : undefined,
              );
              await dokployGenerator(tree, {
                api: 'apps/backend',
                owner: 'Acme-Org',
                ...hostOptions,
                ...(postgres ? { database: 'packages/db' } : {}),
                ...(registry ? { registryUser: 'octocat' } : {}),
              });
              const root = join(folder.path, 'checkout');
              await cp(stackModule, join(root, 'dokploy-stack'), {
                recursive: true,
                filter: (source) => !source.includes('.terraform'),
              });
              for (const change of tree.listChanges()) {
                if (
                  change.type === 'DELETE' ||
                  !/^(?:infra\/|compose\.yml$)/.test(change.path)
                ) {
                  continue;
                }
                const path = join(root, change.path);
                await mkdir(dirname(path), { recursive: true });
                await writeFile(
                  path,
                  (change.content?.toString() ?? '').replace(
                    stackModuleSource,
                    '../../../../dokploy-stack',
                  ),
                );
              }
              const environment = join(root, production);

              // validate needs the init before it, so the two run in order
              // and a failed init stops the case.
              const tofu = async (...args: string[]) => {
                const run = await new Command('tofu', args, {
                  env: { ...process.env, TF_PLUGIN_CACHE_DIR: pluginCache },
                  clock: globalThis,
                  cwd: environment,
                }).run();
                if (run.exitCode !== 0) {
                  assert.fail(
                    `host ${hostMode}, postgres ${String(postgres)}, registry ${String(registry)}: tofu ${args.join(' ')}\n${run.stdout}${run.stderr}`,
                  );
                }
              };
              await tofu(
                'init',
                '-backend=false',
                '-input=false',
                '-lockfile=readonly',
              );
              await tofu('validate', '-no-color');
            },
          ),
        ),
      ),
    );
  },
);

test('a zone without a host, or a host outside its zone, stops the generator', async () => {
  const tree = await workspace();

  await assert.rejects(
    dokployGenerator(tree, {
      api: 'apps/backend',
      owner: 'acme',
      zone: 'example.com',
    }),
    /The zone "example\.com" needs a host in it\./,
  );
  await assert.rejects(
    dokployGenerator(tree, {
      api: 'apps/backend',
      owner: 'acme',
      host: 'app.example.org',
      zone: 'example.com',
    }),
    /The host "app\.example\.org" is not a name in the zone "example\.com"\./,
  );
});

test('what dokploy writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    database: 'packages/db',
  });

  assert.deepEqual(await lintManifests(tree), []);
});

test('the workflows run under production and leave the devDependencies to setup-workspace, and the .env.example of infra sets NODE_ENV=production', async () => {
  const tree = await workspace();

  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

  for (const path of [
    '.github/workflows/check-and-test.yml',
    '.github/workflows/deploy.yml',
  ]) {
    assert.match(
      read(tree, path),
      /^env:\n(?: {2}.*\n)*? {2}NODE_ENV: production\n/m,
      path,
    );
    assert.doesNotMatch(read(tree, path), /npm_config_include/, path);
  }
  assert.match(
    read(tree, 'infra/.env.example'),
    /^# .+\nNODE_ENV=production$/m,
  );
});
