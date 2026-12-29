import assert from 'node:assert/strict';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { type Tree, updateJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  type GeneratedManifest,
  readManifest,
} from '../../testing/generated-json.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import { captureLogs } from '../../testing/logger.ts';
import { tofuOnPath } from '../../testing/tofu.ts';
import { stackModuleSource } from '../dokploy/files.ts';
import dokployGenerator from '../dokploy/generator.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import pairGenerator from '../pair/generator.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import { appPackageVersions, zukhrufVersion } from '../versions.ts';
import authGenerator from './generator.ts';

const options = { backend: 'apps/backend', db: 'packages/db' };

test('a backend that the db package is not wired into stops the generator', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, { directory: 'packages/db' });

  await assert.rejects(authGenerator(tree, options), {
    message:
      'apps/backend/src/startup.ts does not create the client of @acme/db. Run @zukhruf/nx:prisma packages/db --backend apps/backend first.',
  });
});

test('a backend whose src/app.ts has no "\\napp.notFound((c) =>" stops the generator, which names both', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  const file = 'apps/backend/src/app.ts';
  tree.write(
    file,
    (tree.read(file, 'utf-8') ?? '').replaceAll('\napp.notFound((c) =>', ''),
  );

  await assert.rejects(authGenerator(tree, options), {
    message: `${file} has no "\\napp.notFound((c) =>", so the generator cannot wire auth into it.`,
  });
});

test('a .env of the backend with auth values keeps them', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  const env =
    'PORT=3000\nCONNECTION_STRING=postgresql://localhost/app\nBETTER_AUTH_SECRET=mine-mine-mine-mine-mine-mine-mine\nBETTER_AUTH_URL=https://api.example.com\n';
  tree.write('apps/backend/.env', env);

  await authGenerator(tree, options);

  assert.equal(tree.read('apps/backend/.env', 'utf-8'), env);
});

test('env.ts declares the secret and the URL, and .env gets a random secret of its own', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 3100 });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await authGenerator(tree, options);

  const env = tree.read('apps/backend/src/env.ts', 'utf-8') ?? '';
  assert.match(env, /BETTER_AUTH_SECRET: z\.string\(\)\.min\(32\),/);
  assert.match(env, /BETTER_AUTH_URL: z\.url\(\),/);
  const example = tree.read('apps/backend/.env.example', 'utf-8') ?? '';
  assert.match(example, /^BETTER_AUTH_SECRET=$/m);
  assert.match(example, /^BETTER_AUTH_URL=http:\/\/localhost:3100$/m);
  const dotenv = tree.read('apps/backend/.env', 'utf-8') ?? '';
  const secret = /^BETTER_AUTH_SECRET=(.*)$/m.exec(dotenv)?.[1] ?? '';
  assert.match(secret, /^[\w-]{43}$/);
  assert.match(dotenv, /^BETTER_AUTH_URL=http:\/\/localhost:3100$/m);
  const other = generatorTree();
  await nodeAppGenerator(other, { directory: 'apps/backend' });
  await prismaGenerator(other, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(other, options);
  assert.notEqual(
    /^BETTER_AUTH_SECRET=(.*)$/m.exec(
      tree.read('apps/backend/.env', 'utf-8') ?? '',
    )?.[1],
    /^BETTER_AUTH_SECRET=(.*)$/m.exec(
      other.read('apps/backend/.env', 'utf-8') ?? '',
    )?.[1],
  );
});

test('the backend trusts the origins of the Vite dev server and portless, and keeps its own', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  tree.write(
    'apps/backend/.env',
    (tree.read('apps/backend/.env', 'utf-8') ?? '').replace(
      /^ALLOWED_ORIGINS=.*$/m,
      'ALLOWED_ORIGINS=https://admin.example.com',
    ),
  );

  await authGenerator(tree, { ...options, web: 'apps/web' });

  assert.match(
    tree.read('apps/backend/.env.example', 'utf-8') ?? '',
    /^ALLOWED_ORIGINS=http:\/\/localhost:5173,https:\/\/web\.\$\{COMPOSE_PROJECT_NAME\}\.localhost$/m,
  );
  assert.match(
    tree.read('apps/backend/.env', 'utf-8') ?? '',
    /^ALLOWED_ORIGINS=https:\/\/admin\.example\.com,http:\/\/localhost:5173,https:\/\/web\.\$\{COMPOSE_PROJECT_NAME\}\.localhost$/m,
  );
});

/** A workspace with a backend, its web app and a db package, ready for auth. */
async function pairedWorkspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  return tree;
}

test("the origins go into ALLOWED_ORIGINS='https://a.example.com' # mine where Compose fills in the variable", async () => {
  const tree = await pairedWorkspace();
  const path = 'apps/backend/.env';
  tree.write(
    path,
    generatedFile(tree, path).replace(
      /^ALLOWED_ORIGINS=.*$/m,
      () => "ALLOWED_ORIGINS='https://a.example.com' # mine",
    ),
  );

  await authGenerator(tree, { ...options, web: 'apps/web' });

  assert.equal(
    /^ALLOWED_ORIGINS=.*$/m.exec(generatedFile(tree, path))?.[0],
    'ALLOWED_ORIGINS="https://a.example.com,http://localhost:5173,https://web.${COMPOSE_PROJECT_NAME}.localhost" # mine',
  );
});

test('a backend whose serve runs on the host gets no variable, and the person gets the origin to add', async () => {
  const tree = await pairedWorkspace();
  tree.write(
    'compose.yml',
    `name: shop\n${generatedFile(tree, 'compose.yml')}`,
  );
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: GeneratedManifest) => {
      manifest.nx.targets.serve.command = 'node src/server.ts';
      return manifest;
    },
  );

  const { warn } = await captureLogs(() =>
    authGenerator(tree, { ...options, web: 'apps/web' }),
  );

  assert.deepEqual(warn, [
    [
      'serve of apps/backend runs on this machine, where nothing fills in ${COMPOSE_PROJECT_NAME}, so ALLOWED_ORIGINS gets no origin of portless. Add https://web.shop.localhost to it in apps/backend/.env.',
    ],
  ]);
  for (const path of ['apps/backend/.env', 'apps/backend/.env.example'])
    assert.match(
      generatedFile(tree, path),
      /^ALLOWED_ORIGINS=http:\/\/localhost:5173$/m,
    );
});

test('in the folder my_shop, which gives no host name, the person gets the name to write', async () => {
  const tree = await pairedWorkspace();
  Object.assign(tree, { root: '/virtual/my_shop' });

  const { warn } = await captureLogs(() =>
    authGenerator(tree, { ...options, web: 'apps/web' }),
  );

  assert.deepEqual(warn, [
    [
      'The stack has the name my_shop, which is no host name: portless serves apps/web at https://web.my-shop.localhost, and sign-in answers 403 there. Write "name: my-shop" in compose.yml.',
    ],
  ]);
});

test('a second run with a web adds nothing twice', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, { ...options, web: 'apps/web' });
  const firstRun = changes(tree);

  await authGenerator(tree, { ...options, web: 'apps/web' });

  assert.deepEqual(changes(tree), firstRun);
});

test('a second run keeps the versions and targets that a person changed and adds the ones that are missing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, { ...options, web: 'apps/web' });
  const backendPath = 'apps/backend/package.json';
  const webPath = 'apps/web/package.json';
  const authCheck = readManifest(tree, backendPath).nx.targets['auth:check'];
  updateJson(tree, backendPath, (manifest: GeneratedManifest) => {
    manifest.dependencies['better-auth'] = '99.0.0';
    Reflect.deleteProperty(manifest.dependencies, '@zukhruf/authentication');
    manifest.nx.targets['auth:generate'] = { command: 'node generate.ts' };
    Reflect.deleteProperty(manifest.nx.targets, 'auth:check');
    return manifest;
  });
  updateJson(tree, webPath, (manifest: GeneratedManifest) => {
    manifest.dependencies['@zukhruf/authentication'] = '99.0.0';
    Reflect.deleteProperty(manifest.dependencies, 'better-auth');
    return manifest;
  });
  const backend = readManifest(tree, backendPath);
  const web = readManifest(tree, webPath);

  await authGenerator(tree, { ...options, web: 'apps/web' });

  backend.dependencies['@zukhruf/authentication'] = zukhrufVersion;
  backend.nx.targets['auth:check'] = authCheck;
  web.dependencies['better-auth'] = appPackageVersions['better-auth'];
  assert.deepEqual(readManifest(tree, backendPath), backend);
  assert.deepEqual(readManifest(tree, webPath), web);
});

test('the web gets the react-router that @zukhruf/authentication peers on, and keeps a newer one', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  const withReactRouter = (version: string) => {
    const manifest = readManifest(tree, 'apps/web/package.json');
    manifest.dependencies['react-router'] = version;
    tree.write('apps/web/package.json', JSON.stringify(manifest));
  };
  const reactRouter = () =>
    readManifest(tree, 'apps/web/package.json').dependencies['react-router'];

  withReactRouter('8.5.1');
  await authGenerator(tree, { ...options, web: 'apps/web' });
  const raised = reactRouter();
  withReactRouter('8.10.0');
  await authGenerator(tree, { ...options, web: 'apps/web' });

  assert.deepEqual([raised, reactRouter()], ['8.5.2', '8.10.0']);
  assert.equal(appPackageVersions['react-router'], '8.5.2');
});

test('a session module that the host changed stays as it is', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, { ...options, web: 'apps/web' });
  const mine = 'export const mine = 1;\n';
  tree.write('apps/backend/src/session.ts', mine);
  tree.write('apps/web/src/session.ts', mine);

  await authGenerator(tree, { ...options, web: 'apps/web' });

  assert.deepEqual(
    [
      tree.read('apps/backend/src/session.ts', 'utf-8'),
      tree.read('apps/web/src/session.ts', 'utf-8'),
    ],
    [mine, mine],
  );
});

test('with the origin of a web app in ALLOWED_ORIGINS, the hosts of better-auth start with the one of the server', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await authGenerator(tree, options);

  const startup = generatedFile(tree, 'apps/backend/src/startup.ts');
  const wiring = startup.slice(startup.indexOf('const allowedOrigins'));
  const given: unknown = runInNewContext(
    wiring.replace('export const auth = createAuth(', 'JSON.stringify('),
    {
      URL,
      prisma: {},
      process: {
        env: {
          ALLOWED_ORIGINS: 'http://localhost:5173',
          BETTER_AUTH_SECRET: 'secret',
          BETTER_AUTH_URL: 'http://localhost:20001',
        },
      },
    },
  );
  assert.deepEqual(JSON.parse(String(given)), {
    prisma: {},
    secret: 'secret',
    baseURL: {
      fallback: 'http://localhost:20001',
      allowedHosts: ['localhost:20001', 'localhost:5173'],
    },
    trustedOrigins: ['http://localhost:5173'],
  });
});

const production = 'infra/src/environments/production';

/** A backend wired to a db package and delivered by the dokploy generator. */
async function deliveredWorkspace(): Promise<Tree> {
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
  return tree;
}

test('with the infra of the dokploy generator, the module call gets the secret and the URL above the marker of its env, and auth.tf the secret', async () => {
  const tree = await deliveredWorkspace();

  await authGenerator(tree, options);

  assert.match(
    tree.read(`${production}/main.tf`, 'utf-8') ?? '',
    /\n {2}env = \{\n(?: {4}[A-Z_]+ += .*\n)+ {4}# The environment on each log event of the app\.\n {4}DEPLOYMENT_ENVIRONMENT = "production"\n {4}# The OTLP collector that gets the logs, the spans and the metrics of the app\.\n {4}OTEL_EXPORTER_OTLP_ENDPOINT = var\.otel_exporter_otlp_endpoint\n {4}# better-auth signs the session cookies with the secret, and builds its links on the URL\.\n {4}BETTER_AUTH_SECRET = random_password\.better_auth\.result\n {4}BETTER_AUTH_URL {4}= "https:\/\/\$\{local\.host\}"\n {4}# Generators add env keys above this line\.\n {2}\}\n\}\n/,
  );
  assert.match(
    tree.read(`${production}/auth.tf`, 'utf-8') ?? '',
    /^resource "random_password" "better_auth" \{\n {2}length {2}= 64\n {2}special = false\n\n {2}lifecycle \{\n {4}prevent_destroy = true\n {2}\}\n\}\n/m,
  );
});

test('a second run changes no file of infra/, and keeps an auth.tf that the repo edited', async () => {
  const tree = await deliveredWorkspace();
  await authGenerator(tree, options);
  tree.write(
    `${production}/auth.tf`,
    (tree.read(`${production}/auth.tf`, 'utf-8') ?? '').replace(
      'length  = 64',
      'length  = 48',
    ),
  );
  const infra = () =>
    [...changes(tree)].filter(([path]) => path.startsWith('infra/'));
  const first = infra();

  await authGenerator(tree, options);

  assert.deepEqual(infra(), first);
  assert.match(
    tree.read(`${production}/auth.tf`, 'utf-8') ?? '',
    /length {2}= 48/,
  );
});

test('a module call whose env lost the marker stops the generator with the two lines to add', async () => {
  const tree = await deliveredWorkspace();
  tree.write(
    `${production}/main.tf`,
    (tree.read(`${production}/main.tf`, 'utf-8') ?? '').replace(
      '    # Generators add env keys above this line.\n',
      '',
    ),
  );

  await assert.rejects(authGenerator(tree, options), {
    message:
      'infra/src/environments/production/main.tf calls module "stack" but its env has no "# Generators add env keys above this line.", so the generator cannot add BETTER_AUTH_SECRET = random_password.better_auth.result and BETTER_AUTH_URL = "https://${local.host}". Add the two lines to env, or put the marker back as the last line of env.',
  });
});

test('a main.tf that does not call module "stack" stays as it is, and gets no auth.tf beside it', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  const main =
    'resource "dokploy_compose" "backend" {\n  env = <<-EOT\n    PUBLIC_HOST=example.com\n  EOT\n}\n';
  tree.write(`${production}/main.tf`, main);

  await authGenerator(tree, options);

  assert.equal(tree.read(`${production}/main.tf`, 'utf-8'), main);
  assert.equal(tree.exists(`${production}/auth.tf`), false);
});

// The host's format:check runs tofu fmt -check and its typecheck tofu validate,
// so the lines that auth adds must pass both beside the dokploy generator's.
// The module call points at the module of the checkout, as in the dokploy
// tests. Copy of the dokploy generator test (strike 2, #4733).

test(
  'the infra with the auth lines is formatted and validates against the dokploy-stack module of the checkout',
  { skip: tofuOnPath ? false : 'tofu is not on PATH' },
  async () => {
    const tree = await deliveredWorkspace();
    await authGenerator(tree, options);
    await using folder = await new TemporaryFiles().directory('zukhruf-nx-');
    // OpenTofu's own plugin cache, the one the dokploy tests share: a tofu
    // init locks it while it adds a provider, so another init waits and then
    // reuses it, and the providers download once per machine, not once per
    // run of this test (#6062, #7877).
    const pluginCache = join(tmpdir(), 'zukhruf-nx-tofu-plugins');
    await mkdir(pluginCache, { recursive: true });
    await cp(
      fileURLToPath(
        new URL('../../../opentofu/dokploy-stack', import.meta.url),
      ),
      join(folder.path, 'dokploy-stack'),
      { recursive: true, filter: (source) => !source.includes('.terraform') },
    );
    for (const change of tree.listChanges()) {
      if (
        change.type === 'DELETE' ||
        !/^(?:infra\/|compose\.yml$)/.test(change.path)
      ) {
        continue;
      }
      const path = join(folder.path, change.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        (change.content?.toString() ?? '').replace(
          stackModuleSource,
          '../../../../dokploy-stack',
        ),
      );
    }

    // validate needs the init before it, so the steps run in order in one
    // test and the first failure stops them.
    const tofu = async (...args: string[]) => {
      const run = await new Command('tofu', args, {
        env: { ...process.env, TF_PLUGIN_CACHE_DIR: pluginCache },
        clock: globalThis,
        cwd: join(folder.path, production),
      }).run();

      assert.equal(
        run.exitCode,
        0,
        `tofu ${args.join(' ')}\n${run.stdout}${run.stderr}`,
      );
    };
    await tofu('fmt', '-check', '-diff', '-recursive');
    await tofu('init', '-backend=false', '-input=false', '-lockfile=readonly');
    await tofu('validate', '-no-color');
  },
);

test('what auth writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await authGenerator(tree, { ...options, web: 'apps/web' });

  assert.deepEqual(await lintManifests(tree), []);
});

const webOrigins =
  /^ALLOWED_ORIGINS=http:\/\/localhost:5173,https:\/\/web\.\$\{COMPOSE_PROJECT_NAME\}\.localhost$/m;

test('auth before pair names pair, and pair then adds the origin that auth could not write', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  const { warn } = await captureLogs(() =>
    authGenerator(tree, { ...options, web: 'apps/web' }),
  );
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.deepEqual(warn, [
    [
      'apps/web has no portless target, so ALLOWED_ORIGINS of apps/backend gets no origin of portless. Run npx nx g @zukhruf/nx:pair --api apps/backend --web apps/web, which writes the target and adds the origin.',
    ],
  ]);
  for (const file of ['.env', '.env.example'])
    assert.match(generatedFile(tree, `apps/backend/${file}`), webOrigins);
});

test('pair run again keeps an origin of portless that a person gave the port of the proxy', async () => {
  const tree = await pairedWorkspace();
  await authGenerator(tree, { ...options, web: 'apps/web' });
  const path = 'apps/backend/.env';
  const env = generatedFile(tree, path).replace(
    '}.localhost\n',
    '}.localhost:8443\n',
  );
  tree.write(path, env);

  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });

  assert.ok(env.includes(':8443'));
  assert.equal(generatedFile(tree, path), env);
});
