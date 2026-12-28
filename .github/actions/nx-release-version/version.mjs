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
// An entry of a release project's migrations.json with no version gets the
// version of the release that first shipped it, in the checkout only (#9986).
// Nx drops an entry with no version silently, so a failure here must stop the
// job before the tag.
//
// Run it from the workspace root as `node --input-type=module - < version.mjs`:
// nx/release resolves from the workspace's node_modules.
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { releaseVersion } from 'nx/release';
import { createNxReleaseConfig } from 'nx/src/command-line/release/config/config.js';
import { readNxJson } from 'nx/src/config/nx-json.js';
import { createProjectFileMapUsingProjectGraph } from 'nx/src/project-graph/file-map-utils.js';
import { createProjectGraphAsync } from 'nx/src/project-graph/project-graph.js';
import { readJsonFile } from 'nx/src/utils/fileutils.js';
import { readNxMigrateConfig } from 'nx/src/utils/package-json.js';

// The migrations file at each release tag that HEAD holds, newest first.
function* releasedMigrations(path) {
  const tags = execFileSync(
    'git',
    [
      'tag',
      '--merged',
      'HEAD',
      '--list',
      'release/*',
      '--sort=-version:refname',
    ],
    { encoding: 'utf8' },
  )
    .split('\n')
    .slice(0, -1);
  const files = execFileSync('git', ['cat-file', '--batch'], {
    input: tags.map((tag) => `${tag}:${path}\n`).join(''),
    maxBuffer: Infinity,
  });
  let offset = 0;
  for (const tag of tags) {
    const version = tag.slice('release/'.length);
    const headerEnd = files.indexOf('\n', offset);
    const header = files.toString('utf8', offset, headerEnd);
    offset = headerEnd + 1;
    if (header === `${tag}:${path} missing`) {
      yield { version, migrations: {} };
      continue;
    }
    const size = Number(header.split(' ')[2]);
    const file = files.toString('utf8', offset, offset + size);
    offset += size + 1;
    try {
      yield { version, migrations: JSON.parse(file) };
    } catch (cause) {
      throw new Error(`${tag}:${path} is not JSON`, { cause });
    }
  }
}

function numberNewMigrations(path, releasing) {
  const migrations = readJsonFile(path);
  const unnumbered = ['generators', 'packageJsonUpdates'].flatMap((kind) =>
    Object.entries(migrations[kind] ?? {})
      .filter(([name, entry]) => {
        if (typeof entry !== 'object' || entry === null)
          throw new Error(`${path}: ${kind} ${name} is no object`);
        // Nx drops an entry whose version is empty or null as it drops one with none.
        return !entry.version;
      })
      .map(([name]) => ({ kind, name, version: releasing })),
  );
  if (unnumbered.length === 0) return;
  try {
    let held = unnumbered;
    for (const released of releasedMigrations(path)) {
      held = held.filter(({ kind, name }) =>
        Object.hasOwn(released.migrations[kind] ?? {}, name),
      );
      if (held.length === 0) break;
      for (const entry of held) entry.version = released.version;
    }
    for (const { kind, name, version } of unnumbered) {
      const { version: _empty, ...entry } = migrations[kind][name];
      migrations[kind][name] = { version, ...entry };
      console.log(`${path}: ${kind} ${name} is of ${version}.`);
    }
    writeFileSync(path, `${JSON.stringify(migrations, null, 2)}\n`);
  } catch (cause) {
    const names = unnumbered.map(({ kind, name }) => `${kind} ${name}`);
    throw new Error(
      `${path}: no version could be written for ${names.join(', ')}`,
      { cause },
    );
  }
}

const graph = await createProjectGraphAsync({ exitOnError: true });
const { error, nxReleaseConfig } = await createNxReleaseConfig(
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
  const projects = Object.values(nxReleaseConfig.groups).flatMap(
    (group) => group.projects,
  );
  for (const project of projects) {
    const { root } = graph.nodes[project].data;
    const { migrations } = readNxMigrateConfig(
      readJsonFile(join(root, 'package.json')),
    );
    if (migrations)
      numberNewMigrations(join(root, migrations), workspaceVersion);
  }
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `version=${workspaceVersion}\ntagged=${tagged !== ''}\n`,
  );
} else {
  console.log(`${process.env.GITHUB_SHA} has nothing to release.`);
}
