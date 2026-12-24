import { posix, sep } from 'node:path';

import { type Tree, writeJson } from '@nx/devkit';
import { type JSONPath, applyEdits, modify } from 'jsonc-parser';
import * as ts from 'typescript';

import { TemporaryFiles } from '@zukhruf/fs';

import { scriptsTsconfig } from '../init/files.ts';

/**
 * The root configs that `@nx/vitest` writes (`vitest.config.mts`, or
 * `vitest.workspace.mts` for Vitest 3) or leaves in place, in the TypeScript
 * extensions that typed lint reads.
 */
const rootVitestConfig =
  /^(?:vite\.config|vitest\.(?:config|workspace|projects))\.[cm]?ts$/;

const rootPath = 'tsconfig.json';
const scriptsPath = 'tsconfig.scripts.json';

const and = new Intl.ListFormat('en', { type: 'conjunction' });

interface Tsconfig {
  include?: string[];
}

/** The workspace as TypeScript reads it. */
interface Workspace {
  tree: Tree;
  /** The root Vitest and Vite configs. */
  configs: string[];
  /**
   * The absolute path that TypeScript gets for the root of the Tree: a folder
   * on disk that holds an empty file for each of `configs` and nothing else.
   * `ts.sys.readDirectory`, the public match of `include` and `exclude`, reads
   * only the disk.
   */
  root: string;
}

/**
 * Puts each root Vitest or Vite config that no tsconfig includes in the root
 * tsconfig.scripts.json, which the root tsconfig.json references first. The
 * root lint reads these files with types (ADR 0035), and typed lint refuses a
 * file in no tsconfig (#8925, ADR 0022). The edits go into the text of a file
 * that is there, so its comments stay. Returns a step by hand for the files
 * that stay in no tsconfig.
 */
export function typeCheckRootVitestConfig(tree: Tree): string[] {
  const configs = tree
    .children('')
    .filter((name) => rootVitestConfig.test(name))
    .toSorted();
  if (configs.length === 0) return [];
  if (!tree.exists(rootPath)) {
    return [
      `the workspace has no ${rootPath}, so no tsconfig includes ${configs.join(', ')} and the root lint cannot parse it; write a ${rootPath} that includes it`,
    ];
  }
  const broken = [rootPath, scriptsPath].flatMap((path) =>
    syntaxErrors(tree, path),
  );
  if (broken.length > 0) {
    return [
      `TypeScript finds a syntax error in ${and.format(broken)}, so no tsconfig is changed; fix it, then, if no tsconfig includes ${and.format(configs)}, put it in the "include" of ${scriptsPath} and ./${scriptsPath} in the "references" of ${rootPath}, or the root lint cannot parse it`,
    ];
  }

  using folder = new TemporaryFiles().directorySync('zukhruf-nx-', {
    files: Object.fromEntries(
      configs.map((config) => [`workspace/${config}`, '']),
    ),
  });
  const workspace: Workspace = {
    tree,
    configs,
    // One folder down, so an include of "../**" walks this folder and not all
    // of os.tmpdir(). TypeScript writes each path with "/", on Windows too.
    root: posix.join(folder.path.replaceAll(sep, posix.sep), 'workspace'),
  };
  const reached = reachedFrom(workspace, rootPath);
  const missing = configs.filter((config) => !reached.files.has(config));
  if (missing.length === 0) return [];

  const text = tree.read(scriptsPath, 'utf8');
  const excluded =
    text === null ? [] : includeInScripts(workspace, text, missing);
  if (text === null) {
    writeJson(tree, scriptsPath, scriptsTsconfig('./', missing));
  }
  const reachesScripts = reached.tsconfigs.has(scriptsPath);
  const scriptsIncludes = excluded.length < missing.length;
  if (!reachesScripts && scriptsIncludes) {
    edit(tree, rootPath, ['references', 0], { path: `./${scriptsPath}` });
  }
  if (excluded.length === 0) return [];
  const byHand = [
    'take it out of that "exclude"',
    `put it in the "include" of ${scriptsPath}`,
  ];
  if (!reachesScripts && !scriptsIncludes) {
    byHand.push(
      `put ./${scriptsPath} in the "references" of ${rootPath}, which does not reach it`,
    );
  }
  return [
    `the "exclude" of ${scriptsPath} names ${and.format(excluded)} (its own "exclude" or one that it extends), so no tsconfig includes it and the root lint cannot parse it; ${and.format(byHand)}`,
  ];
}

/** The tsconfig at `path` with the first syntax error that TypeScript finds in it, or nothing. */
function syntaxErrors(tree: Tree, path: string): string[] {
  const text = tree.read(path, 'utf8');
  if (text === null) return [];
  const { error } = ts.parseConfigFileTextToJson(path, text);
  return error === undefined
    ? []
    : [`${path} (${ts.flattenDiagnosticMessageText(error.messageText, ' ')})`];
}

/** Adds the files of `missing` to the `include` of the tsconfig.scripts.json that is there. Returns the ones that its `exclude` keeps out. */
function includeInScripts(
  workspace: Workspace,
  text: string,
  missing: string[],
): string[] {
  const { tree } = workspace;
  const own = ownConfig(scriptsPath, text);
  const { files, include } = parse(workspace, scriptsPath, own);
  const possible = parse(workspace, scriptsPath, {
    ...own,
    include: missing,
  }).files;
  const added = missing.filter(
    (config) => possible.has(config) && !files.has(config),
  );
  if (own.include === undefined && include !== undefined && added.length > 0) {
    // An include of its own replaces the one it extends.
    edit(tree, scriptsPath, ['include'], [...include, ...added]);
  } else {
    for (const config of added) {
      edit(tree, scriptsPath, ['include', -1], config);
    }
  }
  return missing.filter((config) => !possible.has(config));
}

function edit(
  tree: Tree,
  path: string,
  key: JSONPath,
  value: string | string[] | { path: string },
): void {
  const text = tree.read(path, 'utf8');
  if (text === null) throw new Error(`${path} is not in the workspace`);
  tree.write(
    path,
    applyEdits(
      text,
      modify(text, key, value, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
        isArrayInsertion: true,
      }),
    ),
  );
}

/** The tsconfigs that typed lint reaches from `start` through references, and the configs that one of them includes. */
function reachedFrom(
  workspace: Workspace,
  start: string,
): { tsconfigs: Set<string>; files: Set<string> } {
  const tsconfigs = new Set([start]);
  const files = new Set<string>();
  // A Set gives the loop the entries that its body adds.
  for (const path of tsconfigs) {
    const text = workspace.tree.read(path, 'utf8');
    if (text === null) continue;
    const parsed = parse(workspace, path, ownConfig(path, text));
    for (const file of parsed.files) files.add(file);
    for (const reference of parsed.references) tsconfigs.add(reference);
  }
  return { tsconfigs, files };
}

function ownConfig(path: string, text: string): Tsconfig {
  const read: { config?: unknown } = ts.parseConfigFileTextToJson(path, text);
  const { config } = read;
  assertTsconfig(path, config);
  return config;
}

function assertTsconfig(
  path: string,
  value: unknown,
): asserts value is Tsconfig {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError(`TypeScript reads no object in ${path}`);
  }
}

/** What TypeScript reads in `config`, the content of the tsconfig at `path`: the configs it includes, the `include` it has or extends, and the tsconfigs it references. */
function parse(
  { tree, configs, root }: Workspace,
  path: string,
  config: Tsconfig,
): { files: Set<string>; include: string[] | undefined; references: string[] } {
  const inTree = (file: string) => posix.relative(root, file);
  const parsed = ts.parseJsonConfigFileContent(
    // TypeScript writes the include it extends into the object it gets.
    { ...config },
    {
      useCaseSensitiveFileNames: true,
      fileExists: (file) => tree.isFile(inTree(file)),
      readFile: (file) => tree.read(inTree(file), 'utf8') ?? undefined,
      readDirectory: (...args) => ts.sys.readDirectory(...args),
    },
    posix.join(root, posix.dirname(path)),
    undefined,
    posix.join(root, path),
  );
  const raw: unknown = parsed.raw;
  assertTsconfig(path, raw);
  const listed = new Set(parsed.fileNames.map(inTree));
  return {
    files: new Set(configs.filter((file) => listed.has(file))),
    include: raw.include,
    // TypeScript leaves projectReferences out for a tsconfig with none.
    references: (parsed.projectReferences ?? []).map((reference) =>
      inTree(ts.resolveProjectReferencePath(reference)),
    ),
  };
}
