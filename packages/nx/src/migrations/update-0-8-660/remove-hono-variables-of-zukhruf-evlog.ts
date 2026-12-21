import { posix } from 'node:path';

import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  joinPathFragments,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

const name = 'remove-hono-variables-of-zukhruf-evlog';

const SOURCE = /\.[cm]?tsx?$/;

const evlog = '@zukhruf/evlog';
const evlogHono = `${evlog}/hono`;

/** The variables of Hono's ContextVariableMap that @zukhruf/evlog/hono declares. */
const declared = new Set(['log', 'requestId']);

const sections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
] as const;

type Manifest = Partial<
  Record<(typeof sections)[number], Record<string, string>>
>;

/**
 * #9225: @zukhruf/evlog/hono declares the `log` and `requestId` variables of
 * Hono's ContextVariableMap beside requestLogging(), as Hono's own
 * middlewares declare theirs, so node-app's logging.ts no longer writes a
 * `declare module 'hono'` block. A host's own declaration of either member
 * now duplicates the package's, and one of another type (`log?`, a type of
 * its own) fails TS2717 against it. In each TypeScript file whose nearest
 * package.json declares @zukhruf/evlog, the `log` and `requestId` members of
 * `interface ContextVariableMap` in a `declare module 'hono'` block go, with
 * the comments above them; an interface left empty goes, and a block left
 * empty goes with the comments above it; an import binding that only those
 * members read goes, and the import with its last binding. The other members
 * stay. A project of which no file imports @zukhruf/evlog/hono, whose
 * declaration would then not apply, a file that would stop being a module,
 * and a default or namespace import that only those members read stay, each
 * a next step with its file, its line and the step to take by hand. Each removal
 * is a next step.
 */
export default async function removeHonoVariablesOfZukhrufEvlog(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  const manifests = new Map<string, string | undefined>();
  const filesOf = new Map<string, string[]>();
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (
      path.split('/').some((part) => part === 'node_modules' || part === 'dist')
    )
      return;
    const manifest = nearestManifest(tree, posix.dirname(path), manifests);
    if (manifest === undefined) return;
    filesOf.set(manifest, [...(filesOf.get(manifest) ?? []), path]);
  });
  for (const [manifest, files] of filesOf) {
    if (!declaresEvlog(readJson<Manifest>(tree, manifest))) continue;
    const texts = new Map(
      files.flatMap((path) => {
        const text = tree.read(path, 'utf8');
        return text === null ? [] : [[path, text] as const];
      }),
    );
    const augmented = texts.values().some((text) => text.includes(evlogHono));
    for (const [path, before] of texts) {
      if (!before.includes('declare module')) continue;
      const after = removeDeclarations(path, before, augmented, nextSteps);
      if (after === before) continue;
      if (after.trim() === '') {
        tree.delete(path);
        nextSteps.push(`${name}: ${path} goes, since nothing is left in it`);
      } else tree.write(path, after);
    }
  }
  await formatFiles(tree);
  return { nextSteps };
}

/**
 * The text of the file without the members, blocks and imports that go; each
 * removal, and each declaration that stays for a step by hand, joins
 * `nextSteps`.
 */
function removeDeclarations(
  path: string,
  before: string,
  augmented: boolean,
  nextSteps: string[],
): string {
  const source = ts.createSourceFile(
    path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const where = (node: ts.Node): string =>
    `${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  const blocks = source.statements.filter(isHonoAugmentation);
  const members = blocks.flatMap((block) =>
    block.body.statements
      .filter(isVariableMap)
      .flatMap((map) =>
        map.members.filter(
          (member): member is ts.PropertySignature =>
            ts.isPropertySignature(member) &&
            (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
            declared.has(member.name.text),
        ),
      ),
  );
  const [first] = members;
  if (first === undefined) return before;
  const memberNames = (): string =>
    members.map((member) => member.name.getText(source)).join(' and ');
  if (!augmented) {
    nextSteps.push(
      `${name}: ${where(first)} declares ${memberNames()} of ContextVariableMap, but no file of its project imports ${evlogHono}, whose declaration would replace it, so it stays; import requestLogging() of ${evlogHono}, then remove the members by hand.`,
    );
    return before;
  }
  if (!ts.isExternalModule(source)) {
    nextSteps.push(
      `${name}: ${where(first)} declares ${memberNames()} of ContextVariableMap in a file that is no module, where declare module 'hono' declares the module instead of adding to it, so it stays; remove the members by hand.`,
    );
    return before;
  }

  const removedMembers = new Set<ts.Node>(members);
  const gone: ts.Node[] = [];
  const messages: string[] = [];
  for (const member of members)
    messages.push(
      `${where(member)} drops ${member.name.getText(source)} of ContextVariableMap, which ${evlogHono} declares`,
    );
  for (const block of blocks) {
    const emptied = block.body.statements.filter(
      (statement) =>
        isVariableMap(statement) &&
        statement.heritageClauses === undefined &&
        statement.members.every((member) => removedMembers.has(member)),
    );
    if (emptied.length === block.body.statements.length) {
      if (emptied.length > 0) {
        gone.push(block);
        messages.push(
          `${where(block)} drops the declare module 'hono' block, which is empty now`,
        );
      }
      continue;
    }
    for (const statement of block.body.statements) {
      if (emptied.includes(statement)) gone.push(statement);
      else if (isVariableMap(statement))
        gone.push(
          ...statement.members.filter((member) => removedMembers.has(member)),
        );
    }
  }

  const readers = classifyReaders(source, members);
  const changes: StringChange[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const clause = statement.importClause;
    if (clause === undefined || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const module = statement.moduleSpecifier.text;
    const goes = (binding: ts.Identifier): boolean =>
      readers.get(binding.text) === 'removed';
    const named =
      clause.namedBindings !== undefined &&
      ts.isNamedImports(clause.namedBindings)
        ? clause.namedBindings
        : undefined;
    const elements = named?.elements ?? [];
    const others = [
      ...(clause.name === undefined ? [] : [clause.name]),
      ...(clause.namedBindings !== undefined &&
      ts.isNamespaceImport(clause.namedBindings)
        ? [clause.namedBindings.name]
        : []),
    ];
    const goingElements = elements.filter((element) => goes(element.name));
    const goingOthers = others.filter(goes);
    if (goingElements.length === 0 && goingOthers.length === 0) continue;
    if (
      goingElements.length === elements.length &&
      goingOthers.length === others.length
    ) {
      gone.push(statement);
      messages.push(
        `${where(statement)} drops the import of '${module}', which only those members read`,
      );
      continue;
    }
    if (goingOthers.length > 0) {
      nextSteps.push(
        `${name}: ${where(statement)} imports ${goingOthers.map((binding) => binding.text).join(' and ')} of '${module}', which only the dropped members read, beside names that stay, so it stays; remove it by hand.`,
      );
      return before;
    }
    if (named === undefined) continue;
    const kept = elements.filter((element) => !goingElements.includes(element));
    // With no named binding kept, a default binding is: the names go with
    // the comma after it.
    const start =
      clause.name === undefined ? named.getStart(source) : clause.name.getEnd();
    changes.push(
      ...(kept.length === 0
        ? [
            {
              type: ChangeType.Delete,
              start,
              length: named.getEnd() - start,
            } as const,
          ]
        : replace(
            source,
            named,
            `{ ${kept.map((element) => element.getText(source)).join(', ')} }`,
          )),
    );
    messages.push(
      `${where(statement)} drops ${goingElements.map((element) => element.name.text).join(' and ')} from the import of '${module}', which only those members read`,
    );
  }

  changes.push(...deletions(source, gone));
  const after = applyChangesToString(before, changes);
  if (
    after.trim() !== '' &&
    !ts.isExternalModule(
      ts.createSourceFile(path, after, ts.ScriptTarget.Latest, true),
    )
  ) {
    nextSteps.push(
      `${name}: ${where(first)} declares ${memberNames()} of ContextVariableMap, but without them and their imports the file is no module, where declare module 'hono' would declare the module instead of adding to it, so it stays; remove the members by hand.`,
    );
    return before;
  }
  for (const message of messages) nextSteps.push(`${name}: ${message}`);
  return after;
}

interface HonoAugmentation extends ts.ModuleDeclaration {
  readonly body: ts.ModuleBlock;
}

function isHonoAugmentation(
  statement: ts.Statement,
): statement is HonoAugmentation {
  return (
    ts.isModuleDeclaration(statement) &&
    ts.isStringLiteral(statement.name) &&
    statement.name.text === 'hono' &&
    statement.body !== undefined &&
    ts.isModuleBlock(statement.body)
  );
}

function isVariableMap(
  statement: ts.Statement,
): statement is ts.InterfaceDeclaration {
  return (
    ts.isInterfaceDeclaration(statement) &&
    statement.name.text === 'ContextVariableMap'
  );
}

/**
 * Each identifier text of the file outside its imports: `removed` when only
 * the removed members read it, `kept` when anything else does.
 */
function classifyReaders(
  source: ts.SourceFile,
  members: readonly ts.Node[],
): ReadonlyMap<string, 'removed' | 'kept'> {
  const readers = new Map<string, 'removed' | 'kept'>();
  const visit = (node: ts.Node, removed: boolean): void => {
    if (ts.isImportDeclaration(node)) return;
    const inRemoved = removed || members.includes(node);
    if (ts.isIdentifier(node)) {
      if (!inRemoved) readers.set(node.text, 'kept');
      else if (!readers.has(node.text)) readers.set(node.text, 'removed');
    }
    ts.forEachChild(node, (child) => {
      visit(child, inRemoved);
    });
  };
  visit(source, false);
  return readers;
}

/**
 * The changes that delete the nodes, each with the comments and blank lines
 * above it; a run of nodes that ends where the next starts is one change.
 * At the start of the file, the comments above the first node stay, and
 * the blank lines after the run go with it.
 */
function deletions(
  source: ts.SourceFile,
  nodes: readonly ts.Node[],
): StringChange[] {
  const ranges = nodes
    .map((node) => ({ start: node.getFullStart(), end: node.getEnd() }))
    .toSorted((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end)
      last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const text = source.text;
  return merged.map(({ start, end }) => {
    if (start !== 0)
      return { type: ChangeType.Delete, start, length: end - start };
    const first = nodes.find((node) => node.getFullStart() === 0);
    const from = first === undefined ? 0 : first.getStart(source);
    let to = end;
    while (to < text.length && /\s/.test(text.charAt(to))) to += 1;
    return { type: ChangeType.Delete, start: from, length: to - from };
  });
}

function replace(
  source: ts.SourceFile,
  node: ts.Node,
  text: string,
): StringChange[] {
  const start = node.getStart(source);
  return [
    { type: ChangeType.Delete, start, length: node.getEnd() - start },
    { type: ChangeType.Insert, index: start, text },
  ];
}

/** The nearest package.json up from `directory`, cached by directory. */
function nearestManifest(
  tree: Tree,
  directory: string,
  cache: Map<string, string | undefined>,
): string | undefined {
  if (cache.has(directory)) return cache.get(directory);
  const path = joinPathFragments(directory, 'package.json');
  const found = tree.exists(path)
    ? path
    : directory === '.' || directory === ''
      ? undefined
      : nearestManifest(tree, posix.dirname(directory), cache);
  cache.set(directory, found);
  return found;
}

function declaresEvlog(manifest: Manifest): boolean {
  return sections.some((section) => manifest[section]?.[evlog] !== undefined);
}
