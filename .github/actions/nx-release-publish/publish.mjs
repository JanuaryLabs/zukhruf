// Publishes the versions of the release projects that the registry lacks, and
// fails unless the registry then serves every one of them.
//
// Nx's result is not proof: the Release run 49157310280 (0.8.500) logged
// "Published to https://registry.npmjs.org/" for all 52 projects, but the
// registry never recorded @zukhruf/sqlite-open@0.8.500 and
// @zukhruf/statistics@0.8.500, so the run was green while every install of
// their dependents failed with ETARGET (#8150). And a publish can fail with a
// Rekor 409 when sigstore retries a tlog entry that Rekor already holds
// (npm/cli#10078, sigstore/sigstore-js#1708), after which Nx skips the
// dependents (zukhruf 0.5.0, 0.6.3, 0.8.26). So the registry decides what is
// published, before and after the publish. The same check lets a re-run of an
// old Release run publish only what that run left out.
//
// npm stages a publish for minutes before the registry serves it, so the
// script waits for it, publishes once more what is still absent, and waits
// again. npm answers that second publish "Cannot publish over previously
// staged version" while the first one is still staged, which Nx reads as a
// failure (npm/cli#9889): that answer means "keep waiting".
//
// It runs the target, not nx release publish, because nx release publish
// refuses a part of a fixed release group; --excludeTaskDependencies keeps the
// order among the given projects and drops the others.
//
// Run it from the workspace root as
// `node --input-type=module - [--projects=<pattern>] < publish.mjs`:
// nx resolves from the workspace's node_modules.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { createNxReleaseConfig } from 'nx/src/command-line/release/config/config.js';
import { readNxJson } from 'nx/src/config/nx-json.js';
import { createProjectFileMapUsingProjectGraph } from 'nx/src/project-graph/file-map-utils.js';
import { createProjectGraphAsync } from 'nx/src/project-graph/project-graph.js';
import { findMatchingProjects } from 'nx/src/utils/find-matching-projects.js';

const pollEvery = 15_000;
const waitAtMost = 10 * 60_000;
const staged = 'Cannot publish over previously staged version';

const graph = await createProjectGraphAsync({ exitOnError: true });
const { error, nxReleaseConfig } = await createNxReleaseConfig(
  graph,
  await createProjectFileMapUsingProjectGraph(graph),
  readNxJson().release ?? {},
);
if (error) throw new Error(`The release config is invalid: ${error.code}`);

// npm picks a package's registry this way, as Nx's publish does.
const npmConfig = JSON.parse(
  execFileSync('npm', ['config', 'list', '--json'], { encoding: 'utf8' }),
);
// --projects picks a part of the release, for a runner that builds only that
// part (powerd ADR 0005). It is an option, not an environment variable: a
// caller's PROJECTS (CI's test shards set one) must not pick the release.
const {
  values: { projects = '*' },
} = parseArgs({ options: { projects: { type: 'string' } } });
const selected = new Set(
  findMatchingProjects(projects.split(','), graph.nodes),
);
const releases = Object.values(nxReleaseConfig.groups)
  .flatMap((group) => group.projects)
  .filter((project) => selected.has(project))
  .map((project) => {
    const { name, version } = JSON.parse(
      readFileSync(
        join(graph.nodes[project].data.root, 'package.json'),
        'utf8',
      ),
    );
    const scope = name.startsWith('@') ? name.split('/')[0] : undefined;
    const registry =
      (scope && npmConfig[`${scope}:registry`]) ?? npmConfig.registry;
    return {
      project,
      id: `${name}@${version}`,
      url: new URL(
        `${name.replace('/', '%2f')}/${version}`,
        registry.endsWith('/') ? registry : `${registry}/`,
      ),
    };
  });

// The registry's answer for each release it does not serve.
async function absent(candidates) {
  const answers = await Promise.all(
    candidates.map(async (release) => {
      try {
        const response = await fetch(release.url, {
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) return [];
        return [[release, `${response.status} ${await response.text()}`]];
      } catch (error) {
        if (error.name === 'TimeoutError') return [[release, error.message]];
        if (!(error instanceof TypeError)) throw error;
        return [[release, `${error.message}: ${error.cause?.message}`]];
      }
    }),
  );
  return new Map(answers.flat());
}

async function waitFor(candidates) {
  const started = Date.now();
  const waiting = new Set(candidates);
  for (;;) {
    const missing = await absent([...waiting]);
    const seconds = Math.round((Date.now() - started) / 1000);
    for (const release of waiting) {
      if (missing.has(release)) continue;
      waiting.delete(release);
      console.log(`${release.id} is on the registry after ${seconds} s.`);
    }
    if (waiting.size === 0 || Date.now() - started >= waitAtMost) {
      return missing;
    }
    await sleep(pollEvery);
  }
}

function inDependencyOrder(projects) {
  const ordered = [];
  const seen = new Set();
  const visit = (project) => {
    if (seen.has(project)) return;
    seen.add(project);
    for (const { target } of graph.dependencies[project] ?? []) {
      if (projects.includes(target)) visit(target);
    }
    ordered.push(project);
  };
  projects.forEach(visit);
  return ordered;
}

function publishOnceMore(project) {
  const run = spawnSync(
    'npx',
    [
      'nx',
      'run',
      `${project}:nx-release-publish`,
      '--outputStyle=static',
      '--excludeTaskDependencies',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  const output = `${run.stdout}\n${run.stderr}`;
  if (output.includes(staged)) return staged;
  if (run.status === 0) return 'published';
  const lines = output.split('\n').map((line) => line.trim());
  const npmError = lines.indexOf('npm publish error:');
  const answer =
    npmError === -1
      ? undefined
      : lines.slice(npmError + 1).find((line) => line !== '');
  if (answer !== undefined) return answer;
  return `nx exited with ${run.status}`;
}

const unpublished = [...(await absent(releases)).keys()];
if (unpublished.length === 0) {
  console.log('The registry serves every release version.');
  process.exit(0);
}
console.log(
  `Publishing what the registry lacks: ${unpublished.map((release) => release.id).join(', ')}`,
);
spawnSync(
  'npx',
  [
    'nx',
    'run-many',
    '-t',
    'nx-release-publish',
    '--outputStyle=static',
    '--excludeTaskDependencies',
    `--projects=${unpublished.map((release) => release.project).join(',')}`,
  ],
  { stdio: 'inherit' },
);

const lost = await waitFor(unpublished);
if (lost.size === 0) process.exit(0);

const npmAnswers = new Map();
const byProject = new Map(
  [...lost.keys()].map((release) => [release.project, release]),
);
for (const project of inDependencyOrder([...byProject.keys()])) {
  const release = byProject.get(project);
  console.log(`${release.id} is still absent: publishing it once more.`);
  npmAnswers.set(release, publishOnceMore(project));
}

const stillLost = await waitFor([...lost.keys()]);
for (const [release, registryAnswer] of stillLost) {
  console.error(
    `${release.id} is not on the registry: npm answered "${npmAnswers.get(release)}", ${release.url} answers ${registryAnswer}`,
  );
}
process.exit(stillLost.size === 0 ? 0 : 1);
