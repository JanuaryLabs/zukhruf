// The content of each file that npm-release writes. Each is a string in a .ts
// module, so tsc puts it in dist with no copy step (ADR 0009). A `${...}` of
// GitHub Actions is escaped as `\${...}`.
import {
  nxCacheEnvironment,
  nxCacheEnvironmentComment,
  nxCacheInputs,
} from '../dokploy/files.ts';

/** The release policy that nx.json extends (ADR 0031 decision 2). */
export const releaseConfig = '@zukhruf/nx/release.json';

/** The step of ci.yml that a repo which releases each push needs (ADR 0031 decision 4). */
const affectedRangeStepName = '      - name: Find what changed';
const affectedRangeStepAction = `        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''`;
export const affectedRangeStep = `${affectedRangeStepName}\n${affectedRangeStepAction}`;

export const releaseYml = `name: Release

# Releases each push to main and does not wait for CI (Ezz, 2026-11-22: "I want
# the path where release reach npm asap"; zukhruf's root ADRs 0007 and 0008).
# nx-release-version writes the versions into the runner's checkout only: it
# commits, tags and pushes nothing. release-tag then makes release/<version>
# on the pushed commit through the GitHub API, and nx-release-publish publishes
# what was built from it. So nothing reaches npm without its tag, a version
# already on npm is skipped, and a push with nothing to release changes nothing.
on:
  push:
    branches: [main]

# A release is never cancelled: one stopped between the tag and the publish
# would leave a version unpublished. The pushes that arrive during a release
# wait as one pending run, and a newer push replaces it, so the newest push
# releases every commit since the last release.
concurrency:
  group: release
  cancel-in-progress: false

# Nx runs as many tasks at once as the runner has processors (#6729): every
# nx call here reads NX_PARALLEL, which wins over nx.json.
env:
  NX_PARALLEL: 100%

jobs:
  release:
    runs-on: ubuntu-latest
    permissions:
      # release-tag creates refs/tags/release/<version> through the API.
      contents: write
      id-token: write
    # The release restores the npm cache but never writes one.
    cache-mode: read
    steps:
      # The tags come with the history: Nx counts the commits since the newest
      # release tag that the pushed commit holds. The job pushes nothing, so the
      # checkout keeps no credentials.
      - name: Checkout the pushed commit
        uses: actions/checkout@v7
        with:
          ref: \${{ github.sha }}
          fetch-depth: 0
          persist-credentials: false

      - name: Set up the workspace
        uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with:
          registry-url: https://registry.npmjs.org/

      - name: Verify npm authentication
        run: npm whoami
        env:
          NODE_AUTH_TOKEN: \${{ secrets.NPM_ACCESS_TOKEN }}

      # The preVersionCommand of ${releaseConfig}, which nx.json
      # extends, builds the tag:npm:public packages.
      - name: Version the pushed commit
        id: version
        uses: JanuaryLabs/zukhruf/.github/actions/nx-release-version@main

      - name: Tag the pushed commit
        if: steps.version.outputs.version != '' && steps.version.outputs.tagged == 'false'
        uses: JanuaryLabs/zukhruf/.github/actions/release-tag@main
        with:
          version: \${{ steps.version.outputs.version }}

      - name: Publish
        if: steps.version.outputs.version != ''
        uses: JanuaryLabs/zukhruf/.github/actions/nx-release-publish@main
        with:
          token: \${{ secrets.NPM_ACCESS_TOKEN }}
`;

export const ciYml = `name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
  # A run started by hand is a full run (zukhruf's root ADR 0015): every
  # project, not what changed, and no result from the Nx cache, so each task
  # runs.
  workflow_dispatch:

# CI reports on main and gates nothing: release.yml releases each push without
# waiting for it (zukhruf's root ADR 0007). On main a push never cancels the
# run in progress, because pushes come faster than a run ends, and a run that
# is always cancelled never says whether main is green. The pushes that arrive
# meanwhile wait as one pending run: the default queue holds a single pending
# run, and a newer push replaces it. Each push holds the code of the pushes
# before it, and affected-range starts at the last green run, so the next run
# checks every commit it skipped. A release tag can be on a commit that CI has
# not checked yet, so no tag moves that base (tested-tags: ''). On a pull
# request a new push cancels the run in progress. A full run is a group of its
# own, so it never waits behind a push run or replaces one.
concurrency:
  group: \${{ github.workflow }}-\${{ github.event_name == 'workflow_dispatch' && github.run_id || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

permissions:
  # affected-range reads this workflow's runs to find the last green commit.
  actions: read
  contents: read

# Nx runs as many tasks at once as the runner has processors (#6729): every
# nx call here reads NX_PARALLEL, which wins over nx.json.
#
# A full run gives the nx call run-many in place of affected, and Nx reads
# NX_SKIP_NX_CACHE only when it is 'true'.
env:
  NX_PARALLEL: 100%
  SELECTION: \${{ github.event_name == 'workflow_dispatch' && 'run-many' || 'affected' }}
  NX_SKIP_NX_CACHE: \${{ github.event_name == 'workflow_dispatch' }}

jobs:
  ci:
    runs-on: ubuntu-latest
${nxCacheEnvironmentComment.map((line) => `    # ${line}`).join('\n')}
    environment:
      name: ${nxCacheEnvironment.name}
      deployment: ${nxCacheEnvironment.deployment}
    steps:
      - name: Checkout
        uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Set up the workspace
        uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with:
${Object.entries(nxCacheInputs)
  .map(([input, value]) => `          ${input}: ${value}`)
  .join('\n')}

      # The release tags each push, also one that CI has not checked yet, so a
      # release tag is no base: the base is the last green run only. A full
      # run needs no base.
${affectedRangeStepName}
        if: env.SELECTION == 'affected'
${affectedRangeStepAction}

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

      - name: Lint, type check, test and build what changed
        run: npx nx "$SELECTION" -t lint typecheck test build

      - name: Wait for the checks of the whole tree
        wait-all:
`;

export const zizmorYml = `# zizmor (https://docs.zizmor.sh) audits the workflows in CI. Each entry here is
# a choice, with its reason.
rules:
  unpinned-uses:
    config:
      policies:
        # Tags and @main, as zukhruf's actions are called, not commit hashes.
        '*': ref-pin
`;
