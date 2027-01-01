import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { restoreRemoteSink } from '../../testing/restore-remote-sink.ts';
import requireOtlpEndpoint from './require-otlp-endpoint.ts';

const production = 'infra/src/environments/production';
const main = `${production}/main.tf`;
const variables = `${production}/variables.tf`;
const envExample = 'infra/.env.example';
const deploy = '.github/workflows/deploy.yml';

const setTheVariable =
  'require-otlp-endpoint: set the repository variable OTEL_EXPORTER_OTLP_ENDPOINT to the URL of your OTLP collector (gh variable set OTEL_EXPORTER_OTLP_ENDPOINT --body <url>), and TF_VAR_otel_exporter_otlp_endpoint in infra/.env for a local preview. The next deploy fails at the plan until it is set';

/** Each part of the infra that names the endpoint, and what stood in its place before #11746. */
const older: [path: string, part: RegExp, before: string][] = [
  [
    main,
    /^ {4}# The OTLP collector .*\n {4}OTEL_EXPORTER_OTLP_ENDPOINT = .*\n/m,
    '',
  ],
  [variables, /\nvariable "otel_exporter_otlp_endpoint" \{[\s\S]*?\n\}\n/, ''],
  [
    envExample,
    /\n# URL of the OTLP collector [\s\S]*?\nTF_VAR_otel_exporter_otlp_endpoint=\n/,
    '',
  ],
];

const deployBefore = {
  public: '',
  private: `      # The Dokploy registry logs the server in to GHCR with this token.
      TF_ENV: >-
        {"TF_VAR_ghcr_pull_token": \${{ toJSON(secrets.GHCR_PULL_TOKEN) }}}
`,
};

/** A backend delivered by dokploy as the generators wrote it before #11746, and the files that they wrote before #12174. */
async function deliveredBefore(
  images: keyof typeof deployBefore,
): Promise<{ tree: Tree; now: Map<string, string | undefined> }> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  restoreRemoteSink(tree);
  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    ...(images === 'private' ? { registryUser: 'octocat' } : {}),
  });
  const now = changes(tree);
  for (const [path, part, before] of [
    ...older,
    [
      deploy,
      /(?: {6}#.*\n)+ {6}TF_ENV: >-\n(?: {8}.*\n)+/,
      deployBefore[images],
    ] as const,
  ]) {
    replace(tree, path, part, before);
  }
  return { tree, now };
}

function replace(tree: Tree, path: string, part: RegExp, by: string): void {
  const text = generatedFile(tree, path);
  assert.match(text, part);
  tree.write(
    path,
    text.replace(part, () => by),
  );
}

test('the env keys and the variables that a person added stay', async () => {
  const { tree } = await deliveredBefore('public');
  replace(
    tree,
    main,
    /^ {4}# Generators add/m,
    '    MAIL_FROM = var.mail_from\n    # Generators add',
  );
  const own = `${generatedFile(tree, variables)}\nvariable "mail_from" {}\n`;
  tree.write(variables, own);

  await requireOtlpEndpoint(tree);

  assert.match(
    generatedFile(tree, main),
    /\n {4}MAIL_FROM = var\.mail_from\n {4}# The OTLP collector .*\n {4}OTEL_EXPORTER_OTLP_ENDPOINT = var\.otel_exporter_otlp_endpoint\n {4}# Generators add env keys above this line\.\n/,
  );
  assert.ok(
    generatedFile(tree, variables).startsWith(
      `${own}\nvariable "otel_exporter_otlp_endpoint" {\n`,
    ),
  );
});

test('a deploy workflow with a TF_ENV of a person stays, and a next step gives the entry to add', async () => {
  const { tree } = await deliveredBefore('public');
  replace(
    tree,
    deploy,
    / {6}HCLOUD_TOKEN: .*\n/,
    '      HCLOUD_TOKEN: ${{ secrets.HCLOUD_TOKEN }}\n      TF_ENV: ${{ secrets.OURS }}\n',
  );
  const own = generatedFile(tree, deploy);

  const { nextSteps } = await requireOtlpEndpoint(tree);

  assert.equal(generatedFile(tree, deploy), own);
  assert.match(
    generatedFile(tree, main),
    /OTEL_EXPORTER_OTLP_ENDPOINT = var\.otel_exporter_otlp_endpoint/,
  );
  assert.deepEqual(nextSteps, [
    'require-otlp-endpoint: .github/workflows/deploy.yml does not call tofu-apply.yml with the secrets that dokploy wrote, so it stays, and the next deploy fails at the plan. By hand: add "TF_VAR_otel_exporter_otlp_endpoint": ${{ toJSON(vars.OTEL_EXPORTER_OTLP_ENDPOINT) }} to the JSON of TF_ENV in the job that applies infra',
    setTheVariable,
  ]);
});

test('an infra with a main.tf without the marker stays as it is, and one next step gives each line to add', async () => {
  const change = (tree: Tree) => {
    replace(tree, main, /^ {4}# Generators add env keys.*\n/m, '');
  };
  const { tree } = await deliveredBefore('public');
  change(tree);
  const before = changes(tree);

  const { nextSteps } = await requireOtlpEndpoint(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, [
    `require-otlp-endpoint: module "stack" of ${main} has no line "# Generators add env keys above this line.", or ${variables} is gone or declares otel_exporter_otlp_endpoint already, so production stays as it is, and a backend that requires OTEL_EXPORTER_OTLP_ENDPOINT stops at its start there. By hand: declare variable "otel_exporter_otlp_endpoint" with no default in variables.tf if it is not there, add OTEL_EXPORTER_OTLP_ENDPOINT = var.otel_exporter_otlp_endpoint to the env of module "stack", add "TF_VAR_otel_exporter_otlp_endpoint": \${{ toJSON(vars.OTEL_EXPORTER_OTLP_ENDPOINT) }} to the JSON of TF_ENV in ${deploy}, and set that repository variable`,
  ]);
});

test('a production that names its collector already, as OTEL_EXPORTER_OTLP_ENDPOINT, stays, with no next step', async () => {
  const key = 'OTEL_EXPORTER_OTLP_ENDPOINT';
  const { tree } = await deliveredBefore('public');
  replace(
    tree,
    main,
    /^ {4}# Generators add/m,
    `    ${key} = module.logs.collector_endpoint\n    # Generators add`,
  );
  const before = changes(tree);

  const { nextSteps } = await requireOtlpEndpoint(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('each other environment that calls dokploy-stack without the endpoint stays, and gets a next step that names it', async () => {
  const { tree } = await deliveredBefore('public');
  const environments = 'infra/src/environments';
  const without = generatedFile(tree, main);
  tree.write(`${environments}/staging/main.tf`, without);
  tree.write(
    `${environments}/preview/main.tf`,
    without.replace('module "stack"', 'module "preview"'),
  );
  tree.write(
    `${environments}/demo/main.tf`,
    without.replace(
      '    # Generators add',
      '    OTEL_EXPORTER_OTLP_ENDPOINT = "https://otlp.example.com"\n    # Generators add',
    ),
  );
  tree.write(
    `${environments}/logs/main.tf`,
    'module "logs" {\n  source = "../../modules/logs"\n}\n',
  );
  tree.write(`${environments}/empty/variables.tf`, '');
  const others = () =>
    [...changes(tree)].filter(
      ([path]) =>
        path.startsWith(`${environments}/`) &&
        !path.startsWith(`${production}/`),
    );
  const before = others();

  const { nextSteps } = await requireOtlpEndpoint(tree);

  const step = (environment: string) =>
    `require-otlp-endpoint: ${environments}/${environment}/main.tf calls dokploy-stack without OTEL_EXPORTER_OTLP_ENDPOINT, so it stays as it is, and a backend that requires the endpoint stops at its start there. By hand: add OTEL_EXPORTER_OTLP_ENDPOINT to the env of that call, with the URL of the OTLP collector`;
  assert.deepEqual(others(), before);
  assert.deepEqual(
    new Set(nextSteps),
    new Set([setTheVariable, step('preview'), step('staging')]),
  );
  assert.equal(nextSteps.length, 3);
});
