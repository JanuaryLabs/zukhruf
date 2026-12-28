// The content of each file that dokploy writes. Each is a string in a .ts
// module, so tsc puts it in dist with no copy step (ADR 0009). A `${...}` of
// OpenTofu, Compose or GitHub Actions is escaped as `\${...}`.
import { variablePrefix } from '../node-app/image/compose-service.ts';
import type { Stack } from './generator.ts';
import {
  type Provider,
  dokployProvider,
  hcloudProvider,
  randomProvider,
} from './providers.ts';

/** The root of the OpenTofu project. */
export const infraRoot = 'infra';

/** The module that holds the Dokploy delivery, at the ref of zukhruf's actions (ADR 0015). */
export const stackModuleSource =
  'git::https://github.com/JanuaryLabs/zukhruf.git//packages/nx/opentofu/dokploy-stack?ref=main';

/** The last line of the env map of the module call: the auth generator adds its keys above it. */
export const envMarker = '# Generators add env keys above this line.';

/**
 * The lines of the env map that label each log event of the deployed app
 * production: node-app's env.ts requires DEPLOYMENT_ENVIRONMENT (#6701). The
 * comment line ends the alignment group of tofu fmt, so the key keeps one
 * space before its `=`. mainTf writes them, and a migration adds them above
 * the marker of a main.tf that has no DEPLOYMENT_ENVIRONMENT.
 */
export const deploymentEnvironmentStackEnv = [
  '# The environment on each log event of the app.',
  'DEPLOYMENT_ENVIRONMENT = "production"',
] as const;

/** The lines of the env map that name the OTLP collector of the deployed app, which node-app's env.ts requires (#11746). */
export const otlpEndpointStackEnv = [
  '# The OTLP collector that gets the logs, the spans and the metrics of the app.',
  'OTEL_EXPORTER_OTLP_ENDPOINT = var.otel_exporter_otlp_endpoint',
] as const;

/** The block of variables.tf for the endpoint. It has no default, so a plan with no address fails before a deploy. */
export const otlpEndpointVariable = `
variable "otel_exporter_otlp_endpoint" {
  description = "URL of the OTLP collector, supplied through TF_VAR_otel_exporter_otlp_endpoint."
  type        = string

  # toJSON() in deploy.yml renders an unset repository variable as null.
  validation {
    condition     = can(regex("^https?://([^[:space:]/?#@]*@)?(\\\\[[0-9A-Fa-f:.]+\\\\]|[^][:space:]/:?#@[]+)(:[0-9]{1,5})?([/?#][^[:space:]]*)?$", var.otel_exporter_otlp_endpoint))
    error_message = "The OTLP endpoint is not a URL: set the repository variable OTEL_EXPORTER_OTLP_ENDPOINT."
  }
}
`;

/** The entry of infra/.env.example for the endpoint. */
export const otlpEndpointEnvExample = `
# URL of the OTLP collector that gets the logs, the spans and the metrics of the
# app. CI reads it from the repository variable OTEL_EXPORTER_OTLP_ENDPOINT.
TF_VAR_otel_exporter_otlp_endpoint=
`;

/** The entry of TF_ENV in deploy.yml that gives the plan the endpoint. */
export const otlpEndpointTfEnv =
  '"TF_VAR_otel_exporter_otlp_endpoint": ${{ toJSON(vars.OTEL_EXPORTER_OTLP_ENDPOINT) }}';

/** The lines that give an infra written before #11746 the endpoint, for a person to add. */
export const otlpEndpointByHand = `By hand: declare variable "otel_exporter_otlp_endpoint" with no default in variables.tf if it is not there, add ${otlpEndpointStackEnv[1]} to the env of module "stack", add ${otlpEndpointTfEnv} to the JSON of TF_ENV in .github/workflows/deploy.yml, and set that repository variable`;

/** Each module call of a main.tf, as tofu fmt lays it out. */
export function moduleCalls(mainTf: string): string[] {
  return Array.from(
    mainTf.matchAll(/^module "[^"]+" \{\n[\s\S]*?^\}/gm),
    ([call]) => call,
  );
}

/** The call that mainTf writes, which a repo may have replaced by its own. */
export function stackCall(mainTf: string): string | undefined {
  return moduleCalls(mainTf).find((call) => call.startsWith('module "stack" '));
}

export function setsOtlpEndpoint(moduleCall: string): boolean {
  return /^\s*"?OTEL_EXPORTER_OTLP_ENDPOINT"?\s*=/m.test(moduleCall);
}

/** TF_ENV of deploy.yml, for images that the server pulls with a token and for images that need none. */
export const deployTfEnv = {
  private: `      # The Dokploy registry logs the server in to GHCR with this token. The app
      # sends its logs, spans and metrics to this endpoint.
      TF_ENV: >-
        {"TF_VAR_ghcr_pull_token": \${{ toJSON(secrets.GHCR_PULL_TOKEN) }},
        ${otlpEndpointTfEnv}}
`,
  public: `      # The app sends its logs, spans and metrics to this endpoint.
      TF_ENV: >-
        {${otlpEndpointTfEnv}}
`,
} as const;

/** The image of the service `database`, on a laptop and in production. */
export const postgresImage = 'postgres:18-alpine';

// The module requires random even without a database, so the lock always has it.
const providers: Provider[] = [dokployProvider, hcloudProvider, randomProvider];

const image = (stack: Stack, name: string) =>
  `ghcr.io/${stack.owner}/${stack.name}-${name}:latest`;

const hostDescription = (stack: Stack) =>
  stack.host.kind === 'dns'
    ? stack.host.host
    : `${stack.name}.<server ipv4>.sslip.io`;

export const gitignore = `# State is committed ENCRYPTED (git is the state store) at
# src/terraform.tfstate. Only unencrypted backups and lock files are ignored.
#
# CRITICAL: *.backup files are PLAINTEXT and must NEVER be committed.
*.backup
.terraform.tfstate.lock.info

# Provider plugins / module cache
.terraform/

# Saved plans are regenerated by preview and freshness-guarded.
tfplan

# tfvars can carry secrets
*.tfvars
*.tfvars.json

# Crash logs
crash.log
crash.*.log

# Local overrides
override.tf
override.tf.json
*_override.tf
*_override.tf.json
`;

// Prettier reads the root ignore files only, so the provider caches that
// tofu init writes, the saved plan and the state are named here.
export const prettierignore = `.terraform
tfplan
${infraRoot}/src/terraform.tfstate
`;

// The image's build context is the workspace root, and the backend's
// Dockerfile copies all of it into the build stage and its cache. The
// provider caches that tofu init writes stay out, and so do the state, its
// PLAINTEXT backups and lock info, the tfvars that can carry secrets and the
// saved plan. infra/ itself stays in: npm ci needs each workspace manifest.
export const dockerignore = `**/.terraform
**/*.tfstate
**/*.tfstate.*
**/*.tfvars
**/*.tfvars.json
**/tfplan
`;

// tofu-apply.yml commits the reconciled state after the deploy run that
// applied it, and affected-range bases the next run on that run's commit, so
// Nx must not see the state, or every deploy would ship the infra project
// again (#4695).
export const nxignore = `${infraRoot}/src/terraform.tfstate
`;

export function envExample(stack: Stack): string {
  const record =
    stack.host.kind === 'dns'
      ? ` and manages the\n# ${stack.host.host} record`
      : '';
  const registry = stack.registry
    ? `
# GitHub classic token of ${stack.registry.username} with read:packages only. The
# Dokploy server logs in to GHCR with it and pulls the private images. The stack
# reads it as var.ghcr_pull_token.
GHCR_PULL_TOKEN=
TF_VAR_ghcr_pull_token=\${GHCR_PULL_TOKEN}
`
    : '';
  return `# Operator secrets for the ${stack.name} OpenTofu stack.
#
# Copy to infra/.env (gitignored) and fill in, with unquoted values. Nx loads
# this file for every target of the project, and the @zukhruf/nx/opentofu
# targets (init, preview, show, output) read it. CI reads the same names from
# repository secrets; applies run only in CI (.github/workflows/deploy.yml).

# Every setup runs under production; no code reads NODE_ENV (ADR 0016).
NODE_ENV=production

# Dokploy panel API key (sent as x-api-key). The stack reads it as
# var.dokploy_api_key; Nx expands the reference below.
DOKPLOY_API_KEY=
TF_VAR_dokploy_api_key=\${DOKPLOY_API_KEY}

# Hetzner Cloud API token: reads the ${stack.server} server${record}. The hcloud
# provider reads HCLOUD_TOKEN.
HCLOUD_TOKEN=
${registry}
# State and plan ENCRYPTION passphrase (-> TF_VAR_tf_encryption_passphrase).
# The state is committed to git encrypted; this passphrase is its key.
# Min 16 chars. BACK IT UP: losing it makes the committed state unrecoverable.
TF_ENCRYPTION_PASSPHRASE=
${otlpEndpointEnvExample}`;
}

export const versionsTf = `terraform {
  required_version = ">= 1.12.3"

  required_providers {
${providers
  .map(
    (provider) => `    ${provider.name} = {
      source  = "${provider.source}"
      version = "${provider.version}"
    }`,
  )
  .join('\n')}
  }
}
`;

/** The lock blocks, in the order of their source addresses, as \`tofu init\` writes them. */
export const lockHcl = `# This file is maintained automatically by "tofu init".
# Manual edits may be lost in future updates.

${providers
  .map((provider) => provider.lock)
  .toSorted((a, b) => a.localeCompare(b))
  .join('\n\n')}
`;

export const backendTf = `terraform {
  # Git is the state store: the encrypted state is committed at
  # infra/src/terraform.tfstate, and the apply workflow commits it back.
  backend "local" {
    path = "../../terraform.tfstate"
  }
}
`;

export function encryptionTf(stack: Stack): string {
  const { name } = stack;
  return `variable "tf_encryption_passphrase" {
  description = "Passphrase for the Git-tracked encrypted state and saved plans."
  type        = string
  sensitive   = true

  # CI renders an unset secret as "".
  validation {
    condition     = length(var.tf_encryption_passphrase) > 0
    error_message = "The passphrase is empty: set TF_ENCRYPTION_PASSPHRASE."
  }
}

terraform {
  encryption {
    key_provider "pbkdf2" "${name}" {
      passphrase = var.tf_encryption_passphrase
    }
    method "aes_gcm" "${name}" {
      keys = key_provider.pbkdf2.${name}
    }
    state {
      method   = method.aes_gcm.${name}
      enforced = true
    }
    plan {
      method   = method.aes_gcm.${name}
      enforced = true
    }
  }
}
`;
}

export function providersTf(stack: Stack): string {
  const host =
    stack.host.kind === 'dns'
      ? `"${stack.host.host}"`
      : `"${stack.name}.\${data.hcloud_server.dokploy.ipv4_address}.sslip.io"`;
  const hostComment =
    stack.host.kind === 'dns'
      ? `# host has an A record in the ${stack.host.zone} zone (dns.tf).`
      : `# sslip.io resolves <name>.<ipv4>.sslip.io to <ipv4>, so host needs no DNS
# record.`;
  return `# The Dokploy API of the ${stack.server} server.
${hostComment}
locals {
  dokploy_host = "${stack.dokployHost}"
  host         = ${host}
}

provider "dokploy" {
  host    = local.dokploy_host
  api_key = var.dokploy_api_key
}

# Authenticates with HCLOUD_TOKEN.
provider "hcloud" {}
`;
}

export function dnsTf(stack: Stack): string {
  const server = `data "hcloud_server" "dokploy" {
  name = "${stack.server}"
}
`;
  if (stack.host.kind === 'sslip') return server;
  return `${server}
# One record in the ${stack.host.zone} zone: the stack owns its record, never the zone.
resource "hcloud_zone_rrset" "${stack.name}" {
  zone = "${stack.host.zone}"
  name = "${stack.host.record}"
  type = "A"
  ttl  = 60

  records = [{
    value   = data.hcloud_server.dokploy.ipv4_address
    comment = "${stack.name} on Dokploy"
  }]

  change_protection = true

  lifecycle {
    prevent_destroy = true
  }
}
`;
}

/** The switches of compose.yml in production, aligned as tofu fmt aligns them. */
function stackEnv(stack: Stack): string[] {
  const { app, database } = stack;
  const variable = variablePrefix(app.name);
  const profiles = [app.name, ...(database ? ['database', 'migrate'] : [])];
  const values = {
    COMPOSE_PROFILES: `"${profiles.join(',')}"`,
    [`${variable}_IMAGE`]: `"${image(stack, app.name)}"`,
    [`${variable}_ENV_FILE`]: '".env"',
    ...(database
      ? {
          MIGRATE_IMAGE: `"${image(stack, 'migrate')}"`,
          MIGRATE_REQUIRED: '"true"',
        }
      : {}),
    TRAEFIK_NETWORK: '"dokploy-network"',
    TRAEFIK_NETWORK_EXTERNAL: '"true"',
    PUBLIC_HOST: 'local.host',
    ALLOWED_ORIGINS: '"https://${local.host}"',
  };
  const width = Math.max(...Object.keys(values).map((key) => key.length));
  return Object.entries(values).map(
    ([key, value]) => `${key.padEnd(width)} = ${value}`,
  );
}

export function mainTf(stack: Stack): string {
  const { name, app, database, registry } = stack;
  const databaseInput = database ? '\n  postgres_password = true\n' : '';
  const registryInput = registry
    ? `  registry     = { username = "${registry.username}", password = var.ghcr_pull_token }\n`
    : '';
  return `# zukhruf's dokploy-stack module stores the stack in Dokploy: the project, its
# adopted production environment and the compose.yml of the workspace with its
# env, and, when given, the Postgres password and the GHCR registry. It follows
# zukhruf's main, as the actions of the workflows do.
#
# The description is required in practice: the provider writes the API's
# description into state even when it is unset. Keep it stable: a change
# replaces the environment.
#
# env is the configuration of compose.yml in production: Dokploy writes it to
# .env beside the file. The ${app.name} gets each key too, as its env file is .env.
# ALLOWED_ORIGINS is the public origin: CORS and better-auth trust it.
module "stack" {
  source = "${stackModuleSource}"

  name         = "${name}"
  description  = "${name} at ${hostDescription(stack)} - managed by OpenTofu"
  app          = "${app.name}"
  compose_file = file("\${path.module}/../../../../compose.yml")
${registryInput}${databaseInput}
  env = {
    ${stackEnv(stack).join('\n    ')}
    ${deploymentEnvironmentStackEnv.join('\n    ')}
    ${otlpEndpointStackEnv.join('\n    ')}
    ${envMarker}
  }
}

# Updating the compose only stores it. The stack does not deploy: the release
# job of the deploy workflow runs zukhruf's dokploy-deploy and wait-for-health
# actions after a new image, after an apply that changed the stack
# (tofu-apply's \`changed\`), and after any infra change since the last
# successful deploy, so a failed rollout is retried by the next run.
`;
}

export function outputsTf(stack: Stack): string {
  return `output "dokploy_api" {
  description = "Dokploy API base URL; the release job of the deploy workflow calls compose.deploy there."
  value       = local.dokploy_host
}

output "compose_id" {
  description = "Dokploy compose ID of the stack, for API calls such as compose.one and compose.deploy."
  value       = module.stack.compose_id
}

output "host" {
  description = "The public host of the ${stack.app.name}; the release job waits for https://<host>/api/healthz."
  value       = local.host
}
`;
}

export function variablesTf(stack: Stack): string {
  const registry = stack.registry
    ? `
variable "ghcr_pull_token" {
  description = "GitHub classic token with read:packages, supplied through TF_VAR_ghcr_pull_token."
  type        = string
  sensitive   = true

  # Unlike the other secrets, deploy.yml gives this one through toJSON(), which renders an unset secret as null.
  validation {
    condition     = !contains(["", "null"], var.ghcr_pull_token)
    error_message = "The GHCR pull token is not set: set the GHCR_PULL_TOKEN secret."
  }
}
`
    : '';
  return `# CI renders an unset secret as "", so each variable refuses an empty value.
variable "dokploy_api_key" {
  description = "Dokploy API key supplied through TF_VAR_dokploy_api_key."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.dokploy_api_key) > 0
    error_message = "The Dokploy API key is empty: set DOKPLOY_API_KEY."
  }
}
${registry}${otlpEndpointVariable}`;
}

export const zizmorYml = `# zizmor (https://docs.zizmor.sh) audits the workflows in CI. Each entry
# here is a choice, with its reason.
rules:
  unpinned-uses:
    config:
      policies:
        # Tags and @main, as zukhruf's actions are called, not commit hashes.
        '*': ref-pin
  dangerous-triggers:
    ignore:
      # Runs only after a successful push run of CI on main, and checks out
      # main, never the code of the run that triggered it.
      - deploy.yml
`;

/**
 * The shared Nx cache wiring of a CI job that runs Nx tasks (#6678):
 * checkAndTestYml writes it, and the add-nx-remote-cache migration writes the
 * same values into the ci.yml of a repo that ran the generator before (ADR 0017 decision 6).
 */
export const nxCacheEnvironment = {
  name: "${{ github.event_name == 'push' && 'nx-cache' || '' }}",
  deployment: false,
};
export const nxCacheEnvironmentComment = [
  'On a push to main, the read-write token of the shared Nx cache, which only',
  'main may use. deployment: false reads its secret without a deployment record.',
];
export const nxCacheInputs = {
  'nx-cache-server': '${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}',
  'nx-cache-token': '${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}',
};

export const checkAndTestPath = '.github/workflows/check-and-test.yml';
/** The deploy starts on this name, so both templates read it here. */
export const checkAndTestName = 'Check and test';

/** What differs between the check-and-test.yml of a deployed app and that of a library. */
interface CheckAndTestParts {
  /** The `on` and `concurrency` keys. */
  triggers: string;
  /** The `env` key with its comment. */
  env: string;
  /** A tool that installs in the background until the Nx tasks need it. */
  tool?: { setUp: string; wait: string };
  /** The comment and the step that find the base of nx affected. */
  findChanges: string;
  /** The nx command that gets the targets. */
  nx: string;
}

export function checkAndTestYml(parts: CheckAndTestParts): string {
  const { triggers, env, tool, findChanges, nx } = parts;
  return `name: ${checkAndTestName}

${triggers}

permissions:
  # affected-range reads this workflow's runs to find the last green commit.
  actions: read
  contents: read

${env}

jobs:
  check-and-test:
    runs-on: ubuntu-latest
${nxCacheEnvironmentComment.map((line) => `    # ${line}`).join('\n')}
    environment:
      name: ${nxCacheEnvironment.name}
      deployment: ${String(nxCacheEnvironment.deployment)}
    steps:
      - name: Checkout
        uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false

${tool === undefined ? '' : `${tool.setUp}\n\n`}      - name: Set up the workspace
        uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with:
${Object.entries(nxCacheInputs)
  .map(([input, value]) => `          ${input}: ${value}`)
  .join('\n')}

${findChanges}

      # The checks of the whole tree run beside the affected targets.
      - name: Check Nx workspace sync
        background: true
        run: npx nx sync:check

      - name: Check formatting
        background: true
        run: npx prettier --check .

      - name: Audit the workflows
        background: true
        uses: zizmorcore/zizmor-action@v0.8.1
        with:
          advanced-security: false
          annotations: true

${tool === undefined ? '' : `${tool.wait}\n\n`}      - name: Lint, type check, test and build what changed
        run: ${nx} -t lint typecheck test build

      - name: Wait for the checks of the whole tree
        wait-all:
`;
}

export function appCheckAndTestYml(stack: Stack): string {
  return checkAndTestYml({
    triggers: `on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

# A new push to a pull request replaces its run; every commit on main keeps
# its own run, because the deploy ships a commit only after CI passes for it.
concurrency:
  group: \${{ github.workflow }}-\${{ case(github.event_name == 'pull_request', github.ref, github.sha) }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}`,
    env: `# Every setup runs under production, CI too (ADR 0016 of @zukhruf/nx).
env:
  NODE_ENV: production`,
    tool: {
      setUp: `      # ${stack.projectName}:typecheck runs tofu fmt and validate.
      - name: Set up OpenTofu
        id: tofu
        background: true
        uses: opentofu/setup-opentofu@v2
        with:
          tofu_version: latest
          tofu_wrapper: false`,
      wait: `      - name: Wait for OpenTofu
        wait: tofu`,
    },
    findChanges: `      # Before the first green run, everything counts as changed.
      - name: Find what changed
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main`,
    nx: 'npx nx affected',
  });
}

export function deployYml(stack: Stack): string {
  const { name, app, database, registry } = stack;
  const images = [
    { image: `${name}-${app.name}`, dockerfile: `${app.root}/Dockerfile` },
    ...(database
      ? [
          {
            image: `${name}-migrate`,
            dockerfile: `${database.root}/Dockerfile.migration`,
          },
        ]
      : []),
  ];
  const buildMatrix = images
    .map(
      ({ image, dockerfile }) =>
        `          - image: ${image}\n            dockerfile: ${dockerfile}`,
    )
    .join('\n');
  const promoteMatrix = images
    .map(({ image }) => `          - image: ${image}`)
    .join('\n');
  const packageAccess = registry
    ? `
    # The packages are private: when a package is not linked to this repo, its
    # settings must give this repo's Actions write access (Manage Actions
    # access), or the push is refused.`
    : '';
  return `# Ships every green commit on main, in order: the images, then the infra
# stack, then the rollout. Nothing here is run by hand: a push to main drives
# CI, and CI's success drives this.
name: Deploy

on:
  workflow_run:
    workflows: [${checkAndTestName}]
    types: [completed]
    branches: [main]

# One rollout at a time: each run waits its turn and is never cancelled.
concurrency:
  group: deploy
  cancel-in-progress: false
  queue: max

permissions:
  # affected-range reads this workflow's runs to find the last successful deploy.
  actions: read
  contents: read

# The deploy restores the npm cache that CI wrote and never writes one.
cache-mode: read

env:
  # Every setup runs under production (ADR 0016 of @zukhruf/nx).
  NODE_ENV: production
  SHA: \${{ github.event.workflow_run.head_sha }}

jobs:
  gate:
    if: github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push'
    runs-on: ubuntu-latest
    permissions:
      actions: write
      contents: read
    outputs:
      current: \${{ steps.tested.outputs.current }}
      image: \${{ steps.image.outputs.affected }}
      infra: \${{ steps.infra.outputs.affected }}
    steps:
      - name: Checkout main
        uses: actions/checkout@v7
        with:
          ref: main
          fetch-depth: 0
          persist-credentials: false

      - name: Ship only the commit CI tested
        id: tested
        uses: JanuaryLabs/zukhruf/.github/actions/tested-commit@main

      # A green run that shipped nothing would become affected-range's base and drop the changes it skipped.
      - name: Cancel a run that main moved past
        if: steps.tested.outputs.current == 'false'
        env:
          GH_TOKEN: \${{ github.token }}
          RUN_ID: \${{ github.run_id }}
        run: gh run cancel "$RUN_ID"

      - name: Set up the workspace
        if: steps.tested.outputs.current == 'true'
        uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main

      # The base is the last successful deploy, so a change whose rollout
      # failed stays affected until a rollout succeeds. Before the first
      # deploy, everything counts as changed.
      - name: Find what changed since the last deploy
        if: steps.tested.outputs.current == 'true'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          workflow-id: deploy.yml
          last-successful-event: workflow_run

      # The images hold the projects that their Dockerfiles build.
      - name: Find whether an image changed
        if: steps.tested.outputs.current == 'true'
        id: image
        uses: JanuaryLabs/zukhruf/.github/actions/affected-projects@main
        with:
          projects: '${app.imageProjects.join(' ')}'

      - name: Find whether the stack changed
        if: steps.tested.outputs.current == 'true'
        id: infra
        uses: JanuaryLabs/zukhruf/.github/actions/affected-projects@main
        with:
          projects: '${stack.projectName}'

  # Each image is pushed under the commit first; promote moves :latest only
  # after every image of the commit exists.
  image:
    needs: gate
    if: needs.gate.outputs.current == 'true' && needs.gate.outputs.image == 'true'
    runs-on: ubuntu-latest${packageAccess}
    permissions:
      contents: read
      packages: write
    strategy:
      fail-fast: false
      matrix:
        include:
${buildMatrix}
    steps:
      - uses: actions/checkout@v7
        with:
          ref: \${{ env.SHA }}
          persist-credentials: false

      - name: Build \${{ matrix.image }}
        timeout-minutes: 25
        uses: JanuaryLabs/zukhruf/.github/actions/ghcr-image@main
        with:
          image: \${{ matrix.image }}
          dockerfile: \${{ matrix.dockerfile }}
          sha: \${{ env.SHA }}
          build-args: BUILD_SHA=\${{ env.SHA }}

  # The compose runs :latest; the immutable :sha stays for rollbacks.
  promote:
    needs: image
    runs-on: ubuntu-latest
    permissions:
      packages: write
    strategy:
      fail-fast: false
      matrix:
        include:
${promoteMatrix}
    steps:
      - name: Promote \${{ matrix.image }} to latest
        uses: JanuaryLabs/zukhruf/.github/actions/ghcr-promote@main
        with:
          image: \${{ matrix.image }}
          from: \${{ env.SHA }}

  # After new images, or with none: a failed build stops the stack, so a
  # compose that needs the new images never rolls out with the old ones.
  infra:
    needs: [gate, image, promote]
    if: >-
      always() && needs.gate.result == 'success' && needs.gate.outputs.current == 'true'
      && (needs.image.result == 'success' || needs.image.result == 'skipped')
      && (needs.promote.result == 'success' || needs.promote.result == 'skipped')
    permissions:
      contents: write
    uses: JanuaryLabs/zukhruf/.github/workflows/tofu-apply.yml@main
    with:
      stack: ${infraRoot}
      environment: production
      state_file: ${infraRoot}/src/terraform.tfstate
    secrets:
      TF_ENCRYPTION_PASSPHRASE: \${{ secrets.TF_ENCRYPTION_PASSPHRASE }}
      DOKPLOY_API_KEY: \${{ secrets.DOKPLOY_API_KEY }}
      HCLOUD_TOKEN: \${{ secrets.HCLOUD_TOKEN }}
${registry ? deployTfEnv.private : deployTfEnv.public}
  # Dokploy runs a stored compose only on compose.deploy, so a rollout follows
  # new images, an apply that changed the stack, and any infra change since the
  # last successful deploy (a retry of a failed rollout).
  release:
    needs: [gate, promote, infra]
    if: >-
      always() && needs.infra.result == 'success'
      && (needs.promote.result == 'success' || needs.infra.outputs.changed == 'true' || needs.gate.outputs.infra == 'true')
    runs-on: ubuntu-latest
    steps:
      # Queues the rollout through the Dokploy API and waits until Dokploy
      # reports the deployment done.
      - name: Roll out the compose
        uses: JanuaryLabs/zukhruf/.github/actions/dokploy-deploy@main
        with:
          api-url: \${{ fromJSON(needs.infra.outputs.outputs).dokploy_api }}
          api-key: \${{ secrets.DOKPLOY_API_KEY }}
          compose-id: \${{ fromJSON(needs.infra.outputs.outputs).compose_id }}

      # A new image must report this commit. A rollout without one restarts the
      # old image, which reports the commit it was built from.
      - name: Wait until the ${app.name} answers
        uses: JanuaryLabs/zukhruf/.github/actions/wait-for-health@main
        with:
          url: https://\${{ fromJSON(needs.infra.outputs.outputs).host }}/api/healthz
          sha: \${{ case(needs.promote.result == 'success', env.SHA, '') }}
`;
}
