// Writes the versions that the conventional commits since the last release tag
// ask into the checkout only: it commits, tags and pushes nothing, whatever
// release.version.git says (zukhruf docs/adr/0008). It prints version and
// tagged for GITHUB_OUTPUT, or that the commit has nothing to release.
//
// When a release tag already names HEAD, a run of this commit made the tag and
// stopped before the end (#4692): the version of that tag is written again, so
// that the publish can send what npm does not have. The lock file is not
// updated: nothing reads it after this step.
//
// A workspace whose release groups match no project, as a new repo before its
// first public package, has nothing to release. nx release exits the process
// on that config error instead of throwing it (nx 24.1.1
// handleNxReleaseConfigError), so the check runs first, through the same
// createNxReleaseConfig that releaseVersion calls.
//
// Run it from the workspace root as `node --input-type=module - < version.mjs`:
// nx/release resolves from the workspace's node_modules.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

import { releaseVersion } from 'nx/release';
import { createNxReleaseConfig } from 'nx/src/command-line/release/config/config.js';
import { readNxJson } from 'nx/src/config/nx-json.js';
import { createProjectFileMapUsingProjectGraph } from 'nx/src/project-graph/file-map-utils.js';
import { createProjectGraphAsync } from 'nx/src/project-graph/project-graph.js';

const graph = await createProjectGraphAsync({ exitOnError: true });
const { error } = await createNxReleaseConfig(
  graph,
  await createProjectFileMapUsingProjectGraph(graph),
  readNxJson().release ?? {},
);
if (error?.code === 'RELEASE_GROUP_MATCHES_NO_PROJECTS') {
  console.log(
    `${process.env.GITHUB_SHA} has nothing to release: release group "${error.data.releaseGroupName}" matches no project.`,
  );
  process.exit(0);
}

const tagged = execFileSync(
  'git',
  [
    'for-each-ref',
    '--points-at',
    'HEAD',
    '--format=%(refname:strip=2)',
    'refs/tags/release/*',
  ],
  { encoding: 'utf8' },
).trimEnd();
const { workspaceVersion } = await releaseVersion({
  specifier: tagged === '' ? undefined : tagged.slice('release/'.length),
  gitCommit: false,
  gitTag: false,
  gitPush: false,
  stageChanges: false,
  versionActionsOptionsOverrides: { skipLockFileUpdate: true },
});
if (workspaceVersion) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `version=${workspaceVersion}\ntagged=${tagged !== ''}\n`,
  );
} else {
  console.log(`${process.env.GITHUB_SHA} has nothing to release.`);
}
