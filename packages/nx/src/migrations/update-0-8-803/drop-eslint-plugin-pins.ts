import { basename } from 'node:path';

import {
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { sourceFiles, updateJsonIfChanged } from '../workspace.ts';

const name = 'drop-eslint-plugin-pins';

const ESLINT_PACKAGE = '@zukhruf/eslint';
const NX_PLUGIN = '@nx/eslint-plugin';
const LOCKFILE = 'package-lock.json';

/** The peers that became dependencies of @zukhruf/eslint in this release. */
const movedPackages = new Set([
  '@e18e/eslint-plugin',
  '@eslint-react/eslint-plugin',
  '@eslint/js',
  '@shadcn/lint',
  'eslint-node-test',
  'eslint-plugin-better-tailwindcss',
  'eslint-plugin-es-x',
  'eslint-plugin-functional',
  'eslint-plugin-import-x',
  'eslint-plugin-jsx-a11y-x',
  'eslint-plugin-package-json',
  'eslint-plugin-react-hooks',
  'eslint-plugin-react-you-might-not-need-an-effect',
  'eslint-plugin-regexp',
  'eslint-plugin-unicorn',
  'jsonc-eslint-parser',
  'yaml-eslint-parser',
]);

const pinSections = ['dependencies', 'devDependencies'] as const;

type Manifest = Partial<
  Record<(typeof pinSections)[number], Record<string, string>>
>;

/** One entry of `packages` in package-lock.json: the root, a workspace package, a link to one, or an installed package. */
interface LockedPackage {
  link?: boolean;
  resolved?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface Lockfile {
  /** Absent in a lockfile of npm 6. */
  packages?: Record<string, LockedPackage>;
}

/**
 * #3751, #7487, #10188: @zukhruf/eslint has its plugins and parsers as
 * dependencies, where each host declared them as peers. The root package.json
 * of a repo that declares @zukhruf/eslint loses each of them that nothing else
 * in the repo needs there. One stays, with a next step that names the reason,
 * when a source file, a package.json, a project.json or nx.json names it in a
 * string, or when a package that the repo has without @zukhruf/eslint requires
 * it as a peer. `@eslint/js` also stays beside @nx/eslint-plugin, whose
 * `flat/javascript` and `flat/typescript` load it: Nx 24.0.6 declares it
 * nowhere, and 24.1.1 only as an optional peer. A project's package.json keeps
 * what it declares. A next step names each pin there, but only when the root
 * package.json declares one too: with no pin in the root, the migration reads no
 * project. With no lockfile, npm has installed nothing that requires a peer, so
 * only a mention keeps a pin, and a next step says so.
 */
export default async function dropEslintPluginPins(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  const manifest = readJson<Manifest>(tree, 'package.json');
  const declared = { ...manifest.dependencies, ...manifest.devDependencies };
  const isPin = (dependency: string) =>
    movedPackages.has(dependency) &&
    !(dependency === '@eslint/js' && NX_PLUGIN in declared);
  const pins = Object.keys(declared).filter(isPin);
  if (!(ESLINT_PACKAGE in declared) || pins.length === 0) return { nextSteps };

  const { packages } = tree.exists(LOCKFILE)
    ? readJson<Lockfile>(tree, LOCKFILE)
    : {};
  if (packages === undefined) {
    nextSteps.push(
      `${name}: no ${LOCKFILE} says which packages require ${pins.join(', ')} as a peer; if one of yours does, declare that peer again.`,
    );
  }
  const mentions = mentionsOfMoved(tree);
  const requirers = requirersOfMoved(packages ?? {});
  const dropped = new Set<string>();
  for (const pin of pins) {
    const mention = mentions.get(pin);
    const requirer = requirers.get(pin);
    if (mention !== undefined) {
      nextSteps.push(`${name}: ${pin} stays, because ${mention} names it.`);
    } else if (requirer !== undefined) {
      nextSteps.push(
        `${name}: ${pin} stays, because ${requirer} requires it as a peer.`,
      );
    } else {
      dropped.add(pin);
      nextSteps.push(
        `${name}: package.json no longer declares ${pin}, which ${ESLINT_PACKAGE} brings.`,
      );
    }
  }
  for (const { root } of getProjects(tree).values()) {
    const path = joinPathFragments(root, 'package.json');
    if (path === 'package.json' || !tree.exists(path)) continue;
    const project = readJson<Manifest>(tree, path);
    const kept = Object.keys({
      ...project.dependencies,
      ...project.devDependencies,
    }).filter(isPin);
    if (kept.length === 0) continue;
    nextSteps.push(
      `${name}: ${path} still declares ${kept.join(', ')}; delete each one that nothing in ${root} imports, because ${ESLINT_PACKAGE} brings it.`,
    );
  }
  updateJsonIfChanged(tree, 'package.json', manifest, (after) => {
    for (const section of pinSections) {
      const versions = after[section];
      if (versions === undefined) continue;
      after[section] = Object.fromEntries(
        Object.entries(versions).filter(([pin]) => !dropped.has(pin)),
      );
    }
  });
  await formatFiles(tree);
  return { nextSteps };
}

const jsonFiles = new Set(['package.json', 'project.json', 'nx.json']);
/** `$` starts a value of npm `overrides` that takes the version of a root dependency. */
const stringLiteral = /(['"`])\$?([^'"`\s]+)\1/g;

/**
 * The first `path:line` that names each moved package, or a subpath of it, in
 * a string: an import, a `require`, an `externalDependencies` input, a
 * `$name` of npm `overrides`. In a JSON file a key is no use: it is the pin.
 */
function mentionsOfMoved(tree: Tree): Map<string, string> {
  const mentions = new Map<string, string>();
  const read = (path: string, json: boolean) => {
    const text = tree.read(path, 'utf-8') ?? '';
    for (const match of text.matchAll(stringLiteral)) {
      const specifier = match[2] ?? '';
      // The package of a specifier: `@a/b` of `@a/b/c`.
      const named = specifier
        .split('/', specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (!movedPackages.has(named) || mentions.has(named)) continue;
      const end = match.index + match[0].length;
      if (json && /^\s*:/.test(text.slice(end))) continue;
      const line = text.slice(0, match.index).split('\n').length;
      mentions.set(named, `${path}:${line}`);
    }
  };
  for (const path of sourceFiles(tree)) read(path, false);
  visitNotIgnoredFiles(tree, '', (path) => {
    if (jsonFiles.has(basename(path))) read(path, true);
  });
  return mentions;
}

/**
 * For each moved package, one package that requires it as a peer. The walk
 * starts at the root and the workspace packages and does not enter
 * @zukhruf/eslint or a moved package, so a package that only they bring asks
 * for nothing: eslint-json-compat-utils, which eslint-plugin-package-json
 * brings, has a required peer jsonc-eslint-parser, and @zukhruf/eslint brings
 * that too. An optional peer is not required.
 */
function requirersOfMoved(
  packages: Record<string, LockedPackage>,
): Map<string, string> {
  const requirers = new Map<string, string>();
  const visited = new Set(
    Object.keys(packages).filter((path) => !path.includes('node_modules/')),
  );
  // A Set gives the entries that the loop adds too.
  for (const path of visited) {
    const entry = packages[path];
    if (entry === undefined) continue;
    const peers = Object.keys(entry.peerDependencies ?? {}).filter(
      (peer) => entry.peerDependenciesMeta?.[peer]?.optional !== true,
    );
    for (const peer of peers) {
      if (movedPackages.has(peer) && !requirers.has(peer))
        requirers.set(peer, path.replace(/^.*node_modules\//, ''));
    }
    for (const edge of [
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.devDependencies ?? {}),
      ...Object.keys(entry.optionalDependencies ?? {}),
      ...peers,
    ]) {
      if (edge === ESLINT_PACKAGE || movedPackages.has(edge)) continue;
      const installed = installedPath(packages, path, edge);
      if (installed !== undefined) visited.add(installed);
    }
  }
  return requirers;
}

/** Where Node finds `dependency` from the package at `path`, by its lockfile path; undefined when npm did not install it. */
function installedPath(
  packages: Record<string, LockedPackage>,
  path: string,
  dependency: string,
): string | undefined {
  for (let folder = path; ; folder = folder.replace(/(?:^|\/)[^/]*$/, '')) {
    const candidate = `${folder}${folder === '' ? '' : '/'}node_modules/${dependency}`;
    const entry = packages[candidate];
    // The entry of a workspace package is a link to its folder, a start of the walk.
    if (entry !== undefined) return entry.link === true ? undefined : candidate;
    if (folder === '') return undefined;
  }
}
