// The content of each file that npm-release writes. Each is a string in a .ts
// module, so tsc puts it in dist with no copy step (ADR 0009). A `${...}` of
// GitHub Actions is escaped as `\${...}`.
import { checkAndTestYml } from '../dokploy/files.ts';

/** The release policy that nx.json extends (ADR 0031 decision 2). */
export const releaseConfig = '@zukhruf/nx/release.json';

/** The step of check-and-test.yml that a repo which releases each push needs (ADR 0031 decision 4). */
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

export const libraryCheckAndTestYml = checkAndTestYml({
  triggers: `on:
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
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}`,
  env: `# A full run gives the nx call run-many in place of affected, and Nx reads
# NX_SKIP_NX_CACHE only when it is 'true'.
env:
  SELECTION: \${{ github.event_name == 'workflow_dispatch' && 'run-many' || 'affected' }}
  NX_SKIP_NX_CACHE: \${{ github.event_name == 'workflow_dispatch' }}`,
  findChanges: `      # The release tags each push, also one that CI has not checked yet, so a
      # release tag is no base: the base is the last green run only. A full
      # run needs no base.
${affectedRangeStepName}
        if: env.SELECTION == 'affected'
${affectedRangeStepAction}`,
  nx: 'npx nx "$SELECTION"',
});

export const zizmorYml = `# zizmor (https://docs.zizmor.sh) audits the workflows in CI. Each entry here is
# a choice, with its reason.
rules:
  unpinned-uses:
    config:
      policies:
        # Tags and @main, as zukhruf's actions are called, not commit hashes.
        '*': ref-pin
`;
