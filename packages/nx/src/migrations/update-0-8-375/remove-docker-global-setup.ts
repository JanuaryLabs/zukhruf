import { basename, dirname } from 'node:path';

import {
  type Tree,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { updateJsonIfChanged } from '../workspace.ts';

const name = 'remove-docker-global-setup';
const TAG = 'test:docker';
/** The file that the test plugin passed to --test-global-setup before #7229, under a project root. */
const SETUP = 'src/testing/docker-global-setup.ts';
/** The one statement of a setup that only re-exports the setup of @zukhruf/testing, as its README gave it, in either order. */
const REEXPORT =
  /^export\s*\{\s*(?:globalSetup\s*,\s*globalTeardown|globalTeardown\s*,\s*globalSetup)\s*(?:,\s*)?\}\s*from\s*(['"])@zukhruf\/testing\/docker-global-setup\1\s*;?$/;

interface Tagged {
  tags?: string[];
  nx?: { tags?: string[] };
}

/** The value of a JSON file of the Tree, or undefined when Nx cannot parse it, which joins `nextSteps`. */
function parsed(
  tree: Tree,
  path: string,
  nextSteps: string[],
): Tagged | undefined {
  try {
    return readJson<Tagged>(tree, path);
  } catch (error) {
    // parseJson of @nx/devkit throws a plain Error with the place of the
    // fault; a throw here would stop the pre-push bump of every repo (#7210).
    if (!Error.isError(error)) throw error;
    nextSteps.push(
      `${name}: ${path} is not JSON that Nx reads, so it is left as it is; remove the tag ${TAG} from it by hand (#7229).`,
    );
    return undefined;
  }
}

const withoutTag = (tags: string[]): string[] =>
  tags.filter((tag) => tag !== TAG);

/**
 * #7229: the test target of @zukhruf/nx/test is the same plain `node --test`
 * for every project. Each test process of @zukhruf/testing is a run of its
 * own that exits by itself, so the tag test:docker, the Docker global setup
 * and --test-force-exit are gone, and @zukhruf/testing no longer exports
 * ./docker-global-setup. The tag goes from each project.json and from the
 * `nx.tags` of each package.json. A project's src/testing/docker-global-setup.ts
 * that only re-exports the setup of @zukhruf/testing is deleted; one that does
 * more, or that a target names, is a next step and left.
 */
export default async function removeDockerGlobalSetup(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  const configs: string[] = [];
  const setups: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (['project.json', 'package.json', 'nx.json'].includes(basename(path)))
      configs.push(path);
    else if (path === SETUP || path.endsWith(`/${SETUP}`)) setups.push(path);
  });
  const named = new Set<string>();
  for (const path of configs.toSorted()) {
    const text = tree.read(path, 'utf8') ?? '';
    // A target names the file from the workspace root, or from its own
    // project root, where the plugin's command ran.
    const root = dirname(path);
    for (const setup of setups)
      if (
        text.includes(setup) ||
        (setup.startsWith(`${root}/`) && text.includes(SETUP))
      )
        named.add(setup);
    if (basename(path) === 'nx.json' || !text.includes(TAG)) continue;
    if (parsed(tree, path, nextSteps) === undefined) continue;
    updateJsonIfChanged(tree, path, readJson<Tagged>(tree, path), (config) => {
      if (basename(path) === 'project.json') {
        if (config.tags !== undefined) config.tags = withoutTag(config.tags);
      } else if (config.nx?.tags !== undefined)
        config.nx.tags = withoutTag(config.nx.tags);
    });
  }
  for (const setup of setups.toSorted()) {
    const code = (tree.read(setup, 'utf8') ?? '')
      .replaceAll(/\/\*[\s\S]*?\*\//g, '')
      .replaceAll(/\/\/.*$/gm, '')
      .trim();
    if (named.has(setup)) {
      nextSteps.push(
        `${name}: ${setup} is named by a target, so it is left; remove its --test-global-setup and the file by hand: @zukhruf/testing no longer exports ./docker-global-setup (#7229).`,
      );
    } else if (REEXPORT.test(code)) {
      tree.delete(setup);
      nextSteps.push(
        `${name}: deleted ${setup}, which only re-exported the Docker global setup of @zukhruf/testing (#7229).`,
      );
    } else {
      nextSteps.push(
        `${name}: ${setup} does more than re-export the Docker global setup of @zukhruf/testing, so it is left; @zukhruf/nx/test no longer passes it to --test-global-setup, and @zukhruf/testing no longer exports ./docker-global-setup: move what it does into the tests and delete it (#7229).`,
      );
    }
  }
  await formatFiles(tree);
  return { nextSteps };
}
