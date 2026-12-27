import { parseEnv } from 'node:util';

import type { Tree } from '@nx/devkit';

import { addEnvEntry, entryStart } from '../../env-file.ts';
import type { App } from '../node-app.ts';
import { variablePrefix } from './compose-service.ts';

/** The start of the line up to the value, and the value up to a quote or a comment. */
const profilesLine = new RegExp(
  `(${entryStart('COMPOSE_PROFILES')}(?:[ \\t]*["'])?)([^"'#\\r\\n]*)`,
  'gm',
);

/** Adds what makes a laptop run the app from its source to the root .env.example and .env. */
export function addStackSwitches(
  tree: Tree,
  { name, port }: Pick<App, 'name' | 'port'>,
): void {
  const variable = variablePrefix(name);
  addSwitches(
    tree,
    name,
    `${variable}_PORT=${port}
# Any value, also false, runs the source and restarts it at each save.
${variable}_WATCH=true
`,
  );
}

/** The switches of a laptop. The committed file wins, because what a generator writes from them is committed too. */
export function laptopSwitches(tree: Tree): NodeJS.Dict<string> {
  const [own, committed] = ['.env', '.env.example'].map((path) =>
    parseEnv(tree.read(path, 'utf-8') ?? ''),
  );
  return { ...own, ...committed };
}

/** Turns a profile of compose.yml on in the root .env.example and .env, adds the variables of `lines`, and changes no value that is there. */
export function addSwitches(tree: Tree, profile: string, lines: string): void {
  const text = `# The switches of compose.yml on a laptop. Copy to \`.env\` (gitignored), which
# Docker Compose reads. The settings of an app are in the \`.env\` of the app.
COMPOSE_PROFILES=${profile}
${lines}`;
  for (const path of ['.env.example', '.env']) {
    if (!tree.exists(path)) {
      // A .env with some of the switches only would hide the missing ones.
      tree.write(path, tree.read('.env.example', 'utf-8') ?? text);
      continue;
    }
    addProfile(tree, path, profile);
    for (const [key, value = ''] of Object.entries(parseEnv(lines)))
      addEnvEntry(tree, path, key, value);
  }
}

function addProfile(tree: Tree, path: string, profile: string): void {
  const content = tree.read(path, 'utf-8') ?? '';
  // Compose takes the last line of a variable.
  const last = [...content.matchAll(profilesLine)].at(-1);
  if (last === undefined) {
    addEnvEntry(tree, path, 'COMPOSE_PROFILES', profile);
    return;
  }
  const [line, start = '', value = ''] = last;
  const list = value.trimEnd();
  const profiles = list.split(',').map((entry) => entry.trim());
  // Compose reads * as every profile.
  if (profiles.includes(profile) || profiles.includes('*')) return;
  const added = list === '' ? profile : `${list},${profile}`;
  tree.write(
    path,
    content.slice(0, last.index) +
      start +
      added +
      value.slice(list.length) +
      content.slice(last.index + line.length),
  );
}
