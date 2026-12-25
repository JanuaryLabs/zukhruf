import { basename } from 'node:path';

import {
  type NxJsonConfiguration,
  type PluginConfiguration,
  type Tree,
  formatFiles,
  joinPathFragments,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { pluginName } from '../../generators/init/nx-json.ts';
import { tsxPlugin } from '../../generators/node-app/project/nx-json.ts';
import {
  nodeAppRoots,
  sourceFiles,
  updateJsonIfChanged,
} from '../workspace.ts';

const name = 'serve-backends-on-node';

/** The runners that a shebang can put before its interpreter, as @nx/js reads it. */
const packageRunners = new Set(['npx', 'pnpx', 'bunx']);

/** The sections of a manifest that name packages, not commands. */
const packageSections = new Set([
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'allowScripts',
]);

/** A command word `tsx` in a JSON string: `tsx watch src/a.ts`, `npx tsx a.ts`, `node --import tsx a.ts`. */
const tsxCommand = /(?:^|[\s;&|(=])tsx\s/;

/** An import of the tsx package in source: `'tsx'`, `'tsx/esm'`. */
const tsxImport = /['"]tsx(?:\/[^'"]*)?['"]/;

/**
 * The arguments of a tsx shebang, read as @nx/js/tsx reads it
 * (`/usr/bin/env tsx`, `/usr/bin/env -S tsx --flag`, `/usr/bin/env -S npx
 * tsx`); undefined when the first line is no tsx shebang.
 */
function tsxShebangArguments(content: string): string[] | undefined {
  const firstLine = /^#!(.*)/.exec(content)?.[1];
  if (firstLine === undefined) return undefined;
  let words = firstLine.trim().split(/\s+/).filter(Boolean);
  if (words[0] !== undefined && basename(words[0]) === 'env') {
    words = words.slice(words[1] === '-S' ? 2 : 1);
  }
  if (words[0] !== undefined && packageRunners.has(basename(words[0]))) {
    words = words.slice(1);
  }
  return words[0] !== undefined && basename(words[0]) === 'tsx'
    ? words.slice(1)
    : undefined;
}

/**
 * #9834: node-app wrote `#!/usr/bin/env tsx` as the first line of a backend's
 * src/server.ts, and @nx/node registered @nx/js/tsx in nx.json and tsx in the
 * root package.json, so serve ran `tsx watch src/server.ts`. Node runs the
 * TypeScript itself, so node-app writes `#!/usr/bin/env node` now and
 * @nx/js/node infers serve as `node --watch src/server.ts` in the project root,
 * with the project's .env that Nx loads. In each backend that node-app wrote, a
 * src/server.ts whose first line is a tsx shebang with no arguments gets the
 * node one, and `-S node --import ./src/instrumentation.ts` when the project
 * has that module, so it loads before the server as in the image. nx.json
 * registers @nx/js/node right after @nx/js/tsx, or last when no entry registers
 * @nx/js/tsx. That is its place in a fresh workspace only when the plugins of
 * react-app and prisma stand after it; another order stays until #10431 is
 * answered (ADR 0040). Once no file runs tsx (a tsx shebang, an import of tsx
 * in source, a `tsx` command in a package.json, project.json or nx.json),
 * @nx/js/tsx leaves nx.json and tsx the root package.json; otherwise both stay,
 * and each use is logged. A tsx shebang with arguments, which node may not
 * take, stays and is logged with its file.
 */
export default async function serveBackendsOnNode(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  const backends = nodeAppRoots(tree);
  if (backends.length === 0) return { nextSteps };
  for (const root of backends) {
    const path = joinPathFragments(root, 'src/server.ts');
    const content = tree.read(path, 'utf-8');
    if (content === null) continue;
    const args = tsxShebangArguments(content);
    if (args === undefined) continue;
    if (args.length > 0) {
      nextSteps.push(
        `${name}: ${path}:1 runs tsx with the arguments ${args.join(' ')}, which node may not take, so it stays; serve it on node by hand, as node-app writes server.ts now.`,
      );
      continue;
    }
    const header = tree.exists(
      joinPathFragments(root, 'src/instrumentation.ts'),
    )
      ? '#!/usr/bin/env -S node --import ./src/instrumentation.ts'
      : '#!/usr/bin/env node';
    tree.write(path, content.replace(/^#!.*/, header));
    nextSteps.push(`${name}: ${path} serves on node`);
  }

  const uses = tsxUses(tree);
  updateJsonIfChanged(
    tree,
    'nx.json',
    readJson<NxJsonConfiguration>(tree, 'nx.json'),
    (nxJson) => {
      const plugins = withNodeScripts(nxJson.plugins ?? []);
      nxJson.plugins =
        uses.length === 0
          ? plugins.filter((entry) => pluginName(entry) !== tsxPlugin)
          : plugins;
    },
  );
  if (uses.length === 0) {
    updateJsonIfChanged(
      tree,
      'package.json',
      readJson<Record<string, Record<string, string> | undefined>>(
        tree,
        'package.json',
      ),
      (manifest) => {
        for (const section of ['dependencies', 'devDependencies']) {
          const packages = manifest[section];
          if (packages !== undefined) delete packages['tsx'];
        }
      },
    );
  } else {
    nextSteps.push(
      ...uses.map(
        (use) =>
          `${name}: ${use} runs tsx, so ${tsxPlugin} and the root tsx stay; move it to node and run this migration again.`,
      ),
    );
  }
  await formatFiles(tree);
  return { nextSteps };
}

/**
 * The plugin entries with @nx/js/node right after @nx/js/tsx, or last when no
 * entry registers @nx/js/tsx. A released migration keeps its output, so this is
 * not `placePlugin`: node-app also puts @nx/js/node before the web and db
 * plugins of generators that ran before it (#10171).
 */
function withNodeScripts(
  entries: PluginConfiguration[],
): PluginConfiguration[] {
  const names = entries.map(pluginName);
  if (names.includes('@nx/js/node')) return entries;
  const tsx = names.indexOf(tsxPlugin);
  const place = tsx === -1 ? entries.length : tsx + 1;
  return entries.toSpliced(place, 0, '@nx/js/node');
}

/** Each place of the workspace that runs tsx, as `path` or `path:line`. */
function tsxUses(tree: Tree): string[] {
  const uses: string[] = [];
  for (const path of sourceFiles(tree)) {
    const content = tree.read(path, 'utf-8') ?? '';
    if (tsxShebangArguments(content) !== undefined) {
      uses.push(`${path}:1`);
      continue;
    }
    const line = content.split('\n').findIndex((text) => tsxImport.test(text));
    if (line !== -1) uses.push(`${path}:${line + 1}`);
  }
  const manifests = ['nx.json'];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (['package.json', 'project.json'].includes(basename(path)))
      manifests.push(path);
  });
  for (const path of manifests.toSorted()) {
    const content = tree.read(path, 'utf-8');
    if (content !== null && runsTsx(JSON.parse(content))) uses.push(path);
  }
  return uses;
}

/** Whether a string of `value`, outside the package sections of a manifest, is a command that runs tsx. */
function runsTsx(value: unknown): boolean {
  if (typeof value === 'string') return tsxCommand.test(value);
  if (Array.isArray(value)) return value.some(runsTsx);
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).some(
      ([key, entry]) => !packageSections.has(key) && runsTsx(entry),
    );
  return false;
}
