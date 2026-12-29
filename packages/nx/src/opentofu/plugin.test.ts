import assert from 'node:assert/strict';
import { chmod, mkdir, utimes, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Command, ExitError } from '@zukhruf/process';

import { windowsPlugin } from '../testing/windows-plugin.ts';
import {
  projectJson,
  workspace as temporaryWorkspace,
} from '../testing/workspace.ts';

const pluginEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/opentofu'));
const formatEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/format'));

interface Target {
  executor: string;
  options: { command: string; cwd: string; env?: Record<string, string> };
  configurations?: Record<string, { cwd: string }>;
  cache?: boolean;
  inputs?: unknown[];
  dependsOn?: string[];
}

// A `tofu` on the PATH of the tasks that logs each call to `tofu.log` in the
// workspace root, with the folder it ran in and the variables the targets
// set; `plan -out tfplan` writes the plan, as OpenTofu does.
const fakeTofu = (root: string) => `#!/bin/sh
echo "$(basename "$(pwd)"): tofu $* passphrase=\${TF_VAR_tf_encryption_passphrase-} data=\${TF_DATA_DIR-}" >> "${root}/tofu.log"
if [ "$1" = version ]; then echo "OpenTofu v0.0.0"; fi
if [ "$1" = plan ]; then echo plan > tfplan; fi
`;

// Nx (and Prettier for the format plugin) linked from zukhruf, the fake
// `tofu`, and the plugin entries in `nx.json`.
async function workspace(
  signal: AbortSignal,
  files: Record<string, string>,
  plugins: (string | object)[] = [pluginEntry],
  links: string[] = [],
) {
  const probe = await temporaryWorkspace<Target>({
    files: {
      ...files,
      '.gitignore': 'node_modules\n.nx\n.terraform\ntfplan\n.env\ntofu.log\n',
    },
    plugins,
    links: ['nx', 'prettier', ...links],
    packages: {},
    signal,
  });
  await probe.write('node_modules/.bin/tofu', fakeTofu(probe.path));
  await chmod(join(probe.path, 'node_modules/.bin/tofu'), 0o755);
  return {
    ...probe,
    log: async () => (await probe.read('tofu.log')).trim().split('\n'),
  };
}

const config = 'output "name" {\n  value = "probe"\n}\n';
const readsRootCompose = `locals {
  compose = file("\${path.module}/../../../../../compose.yml")
}
`;
const guard =
  ': "${TF_ENCRYPTION_PASSPHRASE:?TF_ENCRYPTION_PASSPHRASE missing: set it in the environment or in the .env file of the project}" && TF_VAR_tf_encryption_passphrase="$TF_ENCRYPTION_PASSPHRASE"';

// A `.env.schema` whose passphrase is the output of a shell command.
const schema = (command: string) => `# @defaultRequired=true
# ---
# @sensitive
TF_VAR_tf_encryption_passphrase=exec(\`${command}\`)
`;

test('a project with an environment gets the OpenTofu targets, and no apply', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/src/environments/production/main.tf': config,
  });

  const targets = await probe.targets('infra');

  const inputs = [
    '{projectRoot}/src/**/*.tf',
    '{projectRoot}/src/**/*.hcl',
    { runtime: 'tofu version' },
  ];
  const production = {
    cwd: 'packages/infra/src/environments/production',
  };
  assert.partialDeepStrictEqual(targets, {
    format: {
      options: { command: 'tofu fmt -recursive', cwd: 'packages/infra/src' },
    },
    'format:check': {
      options: {
        command: 'tofu fmt -check -recursive',
        cwd: 'packages/infra/src',
      },
      cache: true,
      inputs,
    },
    typecheck: {
      options: {
        command:
          'tofu -chdir=environments/production init -backend=false -input=false -lockfile=readonly && tofu -chdir=environments/production validate',
        cwd: 'packages/infra/src',
        env: { TF_DATA_DIR: '.terraform/validate' },
      },
      cache: true,
      inputs,
    },
    init: {
      options: { command: `${guard} tofu init -input=false`, ...production },
      configurations: { production },
    },
    preview: {
      options: {
        command: `rm -f tfplan && ${guard} tofu plan -out tfplan`,
        ...production,
      },
      dependsOn: ['init'],
    },
    output: { options: { command: `${guard} tofu output`, ...production } },
  });
  assert.match(
    targets['show']?.options.command ?? '',
    /^node ".*\/opentofu\/scripts\/check-plan-fresh\.js" "\.\.\/\.\.\/\.\." && .* tofu show tfplan$/,
  );
  assert.deepEqual(
    Object.keys(targets).filter((name) =>
      ['apply', 'plan', 'validate', 'refresh'].includes(name),
    ),
    [],
  );
});

test('only a *.tf file directly in src/environments/<name> of its own project root makes an environment', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/modules-only/project.json': projectJson('modules-only'),
    'packages/modules-only/src/modules/network/main.tf': config,
    'packages/deep/project.json': projectJson('deep'),
    'packages/deep/src/environments/production/nested/main.tf': config,
    'packages/app/project.json': projectJson('app'),
    'packages/app/stack/project.json': projectJson('stack'),
    'packages/app/stack/src/environments/production/main.tf': config,
  });

  const listed = await probe.nx('show', 'projects', '--withTarget', 'preview');

  assert.equal(listed.exitCode, 0, listed.output);
  assert.equal(listed.stdout.trim(), 'stack');
});

test('each environment is a configuration, production is the default, and typecheck validates each one', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/src/environments/staging/main.tf': config,
    'packages/infra/src/environments/production/main.tf': config,
    'packages/other/project.json': projectJson('other'),
    'packages/other/src/environments/qa/main.tf': config,
    'packages/other/src/environments/dev/main.tf': config,
  });

  const [infra, other] = await Promise.all(
    ['infra', 'other'].map(probe.targets),
  );

  assert.deepEqual(infra?.['init']?.configurations, {
    production: { cwd: 'packages/infra/src/environments/production' },
    staging: { cwd: 'packages/infra/src/environments/staging' },
  });
  assert.equal(
    infra['init'].options.cwd,
    'packages/infra/src/environments/production',
  );
  assert.equal(
    other?.['init']?.options.cwd,
    'packages/other/src/environments/dev',
  );
  assert.equal(
    infra['typecheck']?.options.command,
    [
      'tofu -chdir=environments/production init -backend=false -input=false -lockfile=readonly && tofu -chdir=environments/production validate',
      'tofu -chdir=environments/staging init -backend=false -input=false -lockfile=readonly && tofu -chdir=environments/staging validate',
    ].join(' && '),
  );
});

test('with the paths of Node on Windows, which hold backslashes, the environments are found and the show command holds forward slashes', async (t) => {
  const windows = windowsPlugin(pluginEntry);
  await using probe = await workspace(
    t.signal,
    {
      'packages/infra/project.json': projectJson('infra'),
      'packages/infra/src/environments/staging/main.tf': config,
      'packages/infra/src/environments/production/main.tf': config,
      ...windows.files,
    },
    [windows.plugin],
  );

  const targets = await probe.targets('infra');

  const check = relative(
    join(probe.path, 'packages/infra/src/environments/production'),
    join(
      dirname(pluginEntry),
      'scripts',
      `check-plan-fresh${extname(pluginEntry)}`,
    ),
  );
  assert.deepEqual(Object.keys(targets['show']?.configurations ?? {}), [
    'production',
    'staging',
  ]);
  assert.equal(
    targets['show']?.options.command,
    `node "${check}" "../../.." && ${guard} tofu show tfplan`,
  );
});

test('preview -c staging runs init and plan in staging with the passphrase of the project .env', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/.env': 'TF_ENCRYPTION_PASSPHRASE=from-dotenv\n',
    'packages/infra/src/environments/staging/main.tf': config,
    'packages/infra/src/environments/production/main.tf': config,
  });

  const run = await probe.nx('run', 'infra:preview', '-c', 'staging');

  assert.equal(run.exitCode, 0, run.output);
  assert.deepEqual(await probe.log(), [
    'staging: tofu init -input=false passphrase=from-dotenv data=',
    'staging: tofu plan -out tfplan passphrase=from-dotenv data=',
  ]);
});

test('a target that reads the state stops before tofu when the passphrase is missing', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/src/environments/production/main.tf': config,
    'tofu.log': '',
  });

  const run = await probe.nx('run', 'infra:output');

  assert.notEqual(run.exitCode, 0);
  assert.match(run.output, /TF_ENCRYPTION_PASSPHRASE missing/);
  assert.equal(await probe.read('tofu.log'), '');
});

test('a .env.schema in the project root runs tofu through Varlock, and one of another folder does not', async (t) => {
  await using probe = await workspace(t.signal, {
    '.env.schema': schema('printf from-root'),
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/.env.schema': schema('printf from-schema'),
    'packages/infra/src/environments/production/main.tf': config,
    'packages/other/project.json': projectJson('other'),
    'packages/other/src/.env.schema': schema('printf from-subfolder'),
    'packages/other/src/environments/production/main.tf': config,
  });

  const [infra, other] = await Promise.all(
    ['infra', 'other'].map(probe.targets),
  );

  const varlock = 'varlock run --path "../../../.env.schema" --';
  assert.equal(
    infra?.['init']?.options.command,
    `${varlock} tofu init -input=false`,
  );
  assert.equal(
    infra['preview']?.options.command,
    `rm -f tfplan && ${varlock} tofu plan -out tfplan`,
  );
  assert.ok(
    infra['show']?.options.command.endsWith(
      ` "../../.." && ${varlock} tofu show tfplan`,
    ),
  );
  assert.equal(infra['output']?.options.command, `${varlock} tofu output`);
  assert.equal(
    other?.['init']?.options.command,
    `${guard} tofu init -input=false`,
  );
  assert.equal(other['output']?.options.command, `${guard} tofu output`);
});

test('preview -c staging runs init and plan in staging with the passphrase that the .env.schema resolves', async (t) => {
  await using probe = await workspace(
    t.signal,
    {
      // Nx loads the .env of the root for each task.
      '.env': 'VARLOCK_TELEMETRY_DISABLED=1\n',
      'packages/infra/project.json': projectJson('infra'),
      'packages/infra/.env.schema': schema('printf from-schema'),
      'packages/infra/src/environments/staging/main.tf': config,
      'packages/infra/src/environments/production/main.tf': config,
    },
    [pluginEntry],
    ['varlock'],
  );

  const run = await probe.nx('run', 'infra:preview', '-c', 'staging');

  assert.equal(run.exitCode, 0, run.output);
  assert.deepEqual(await probe.log(), [
    'staging: tofu init -input=false passphrase=from-schema data=',
    'staging: tofu plan -out tfplan passphrase=from-schema data=',
  ]);
});

test('a target stops before tofu and names the key when the .env.schema cannot resolve it', async (t) => {
  await using probe = await workspace(
    t.signal,
    {
      '.env': 'VARLOCK_TELEMETRY_DISABLED=1\n',
      'packages/infra/project.json': projectJson('infra'),
      'packages/infra/.env.schema': schema('exit 1'),
      'packages/infra/src/environments/production/main.tf': config,
      'tofu.log': '',
    },
    [pluginEntry],
    ['varlock'],
  );

  const run = await probe.nx('run', 'infra:output');

  assert.notEqual(run.exitCode, 0);
  assert.match(run.output, /TF_VAR_tf_encryption_passphrase/);
  assert.equal(await probe.read('tofu.log'), '');
});

test('arguments after -- go to tofu output', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/.env': 'TF_ENCRYPTION_PASSPHRASE=secret\n',
    'packages/infra/src/environments/production/main.tf': config,
  });

  const run = await probe.nx('run', 'infra:output', '--', '-raw', 'name');

  assert.equal(run.exitCode, 0, run.output);
  assert.deepEqual(await probe.log(), [
    'production: tofu output -raw name passphrase=secret data=',
  ]);
});

test('typecheck needs no secret, keeps its data folder apart, and replays from the cache', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/src/environments/production/main.tf': config,
  });

  const first = await probe.nx('run', 'infra:typecheck');
  const second = await probe.nx('run', 'infra:typecheck');

  assert.equal(first.exitCode, 0, first.output);
  assert.equal(second.exitCode, 0, second.output);
  assert.match(second.output, /Cache: +1\/1 hit/);
  // `tofu version` runs for the hash of each run; `init` and `validate` run
  // one time.
  assert.deepEqual(
    (await probe.log()).filter((line) => !line.includes('tofu version')),
    [
      'src: tofu -chdir=environments/production init -backend=false -input=false -lockfile=readonly passphrase= data=.terraform/validate',
      'src: tofu -chdir=environments/production validate passphrase= data=.terraform/validate',
    ],
  );
});

test('a change of only the compose.yml of the root makes each OpenTofu project affected that reads it, in an environment or in a module', async (t) => {
  await using probe = await workspace(t.signal, {
    'compose.yml': 'services: {}\n',
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/src/environments/production/main.tf': readsRootCompose,
    'packages/module/project.json': projectJson('module'),
    'packages/module/src/environments/production/main.tf': config,
    'packages/module/src/modules/stack/main.tf': readsRootCompose,
    'packages/own/project.json': projectJson('own'),
    'packages/own/compose.yml': 'services: {}\n',
    'packages/own/compose.dokploy.yml': 'services: {}\n',
    'packages/own/src/environments/production/main.tf': `locals {
  own     = file("\${path.module}/../../../compose.yml")
  dokploy = file("\${path.module}/../../../compose.dokploy.yml")
}
`,
  });

  const affected = await probe.nx(
    'show',
    'projects',
    '--affected',
    '--files=compose.yml',
  );

  assert.equal(affected.exitCode, 0, affected.output);
  assert.deepEqual(affected.stdout.trim().split('\n').toSorted(), [
    'infra',
    'module',
  ]);
});

test('show stops with no plan, shows a fresh plan, and stops when a file of the project or the compose.yml of the root changed after preview', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/.env': 'TF_ENCRYPTION_PASSPHRASE=secret\n',
    'compose.yml': 'services: {}\n',
    'packages/infra/compose.dokploy.yml': 'services: {}\n',
    'packages/infra/src/environments/production/main.tf': readsRootCompose,
    'packages/infra/src/environments/staging/main.tf': config,
  });
  const init = await new Command('git', ['init', '--quiet'], {
    env: process.env,
    clock: globalThis,
    cwd: probe.path,
  }).run({ signal: t.signal });
  if (init.exitCode !== 0) throw new ExitError('git init', init);
  const production = join(
    probe.path,
    'packages/infra/src/environments/production',
  );
  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

  const missing = await probe.nx('run', 'infra:show');
  assert.notEqual(missing.exitCode, 0);
  assert.match(missing.output, /has no tfplan\. Run the preview target/);

  await writeFile(join(production, 'tfplan'), 'plan\n');
  for (const file of [
    'compose.yml',
    'packages/infra/project.json',
    'packages/infra/compose.dokploy.yml',
    'packages/infra/src/environments/production/main.tf',
    'packages/infra/src/environments/staging/main.tf',
  ]) {
    await utimes(join(probe.path, file), at(0), at(0));
  }
  await utimes(join(production, 'tfplan'), at(10), at(10));
  // Ignored by Git, so newer files here do not make the plan stale.
  await mkdir(join(production, '.terraform'));
  await writeFile(join(production, '.terraform/modules.json'), '{}\n');
  await writeFile(
    join(probe.path, 'packages/infra/src/environments/staging/tfplan'),
    'plan\n',
  );
  const fresh = await probe.nx('run', 'infra:show');
  assert.equal(fresh.exitCode, 0, fresh.output);
  assert.deepEqual(await probe.log(), [
    'production: tofu show tfplan passphrase=secret data=',
  ]);

  const compose = join(probe.path, 'compose.yml');
  await utimes(compose, at(20), at(20));
  const staleByRoot = await probe.nx('run', 'infra:show');
  assert.notEqual(staleByRoot.exitCode, 0);
  assert.match(
    staleByRoot.output,
    /tfplan is stale: \.\.\/\.\.\/\.\.\/\.\.\/\.\.\/compose\.yml changed after preview wrote the plan/,
  );

  await utimes(compose, at(0), at(0));
  await utimes(
    join(probe.path, 'packages/infra/compose.dokploy.yml'),
    at(20),
    at(20),
  );
  const stale = await probe.nx('run', 'infra:show');
  assert.notEqual(stale.exitCode, 0);
  assert.match(
    stale.output,
    /tfplan is stale: \.\.\/\.\.\/\.\.\/compose\.dokploy\.yml changed after preview wrote the plan/,
  );
});

test('show takes a plan of a project that does not read the compose.yml of the root as fresh after that file changed', async (t) => {
  await using probe = await workspace(t.signal, {
    'packages/infra/project.json': projectJson('infra'),
    'packages/infra/.env': 'TF_ENCRYPTION_PASSPHRASE=secret\n',
    'packages/infra/src/environments/production/main.tf': config,
    'compose.yml': 'services: {}\n',
  });
  const init = await new Command('git', ['init', '--quiet'], {
    env: process.env,
    clock: globalThis,
    cwd: probe.path,
  }).run({ signal: t.signal });
  if (init.exitCode !== 0) throw new ExitError('git init', init);
  await writeFile(
    join(probe.path, 'packages/infra/src/environments/production/tfplan'),
    'plan\n',
  );
  const later = new Date(Date.now() + 60_000);
  await utimes(join(probe.path, 'compose.yml'), later, later);

  const run = await probe.nx('run', 'infra:show');

  assert.equal(run.exitCode, 0, run.output);
});

test('after @zukhruf/nx/format, an OpenTofu project gets the tofu format targets and another project keeps Prettier', async (t) => {
  await using probe = await workspace(
    t.signal,
    {
      'packages/infra/project.json': projectJson('infra'),
      'packages/infra/src/environments/production/main.tf': config,
      'packages/web/project.json': projectJson('web'),
    },
    [formatEntry, pluginEntry],
  );

  const [infra, web] = await Promise.all(['infra', 'web'].map(probe.targets));

  assert.partialDeepStrictEqual(infra?.['format:check'], {
    options: {
      command: 'tofu fmt -check -recursive',
      cwd: 'packages/infra/src',
    },
    inputs: [
      '{projectRoot}/src/**/*.tf',
      '{projectRoot}/src/**/*.hcl',
      { runtime: 'tofu version' },
    ],
  });
  assert.equal(
    web?.['format:check']?.options.command,
    'prettier --check packages/web',
  );
});
