import { type Tree, formatFiles } from '@nx/devkit';
import * as ts from 'typescript';

import { gitHooksImport, isNew } from '../hook-steps.ts';

const name = 'prove-lint-and-typecheck-before-push';

const path = '.husky/pre-push.ts';

const PROVEN = ['lint', 'typecheck'];

/** A `new Build(…)` whose targets the migration reads. */
interface Build {
  readonly targets: readonly string[];
  /** Where `targets` go to run first, and the text that puts them there. */
  readonly index: number;
  readonly insert: (targets: readonly string[]) => string;
}

/**
 * #8498: init's `.husky/pre-push.ts` builds `lint` and `typecheck` too. Build
 * proves only the targets that it names, so a bump of NewestRelease that turned
 * the lint or the typecheck red reached the remote. The missing ones go first
 * in the Build that runs `build`: a hook can run another Build before it on
 * purpose, as agent-plugin does for its `bundle:check`. A hook where they have
 * no such place is a next step and left.
 */
export default async function proveLintAndTypecheckBeforePush(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const before = tree.read(path, 'utf8');
  if (before === null) return { nextSteps: [] };
  const found = builds(
    ts.createSourceFile(path, before, ts.ScriptTarget.Latest, true),
  );
  const read = found.filter((build) => build !== undefined);
  const missing = PROVEN.filter(
    (target) => !read.some(({ targets }) => targets.includes(target)),
  );
  if (missing.length === 0) return { nextSteps: [] };
  const quoted = missing.map((target) => `'${target}'`).join(', ');
  const building = read.find(({ targets }) => targets.includes('build'));
  // A Build that the migration cannot read may name them.
  if (building === undefined || read.length < found.length) {
    return {
      nextSteps: [
        `${name}: ${path} stays, since the migration finds no place for ${quoted} in a new Build({ targets: […] }) of @zukhruf/git-hooks that runs 'build'; add what its Builds lack by hand, or a bump that breaks the lint or the typecheck can reach the remote (ADR 0033).`,
      ],
    };
  }
  tree.write(
    path,
    before.slice(0, building.index) +
      building.insert(missing) +
      before.slice(building.index),
  );
  await formatFiles(tree);
  return { nextSteps: [`${name}: ${path} builds ${quoted}`] };
}

/** Each Build of the hook in source order, `undefined` for one it cannot read. */
function builds(source: ts.SourceFile): (Build | undefined)[] {
  const local = gitHooksImport(source, 'Build')?.specifier.name.text;
  if (local === undefined) return [];
  const found: (Build | undefined)[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && isNew(node, local))
      found.push(readBuild(source, node));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function readBuild(
  source: ts.SourceFile,
  build: ts.NewExpression,
): Build | undefined {
  const list = (targets: readonly string[]): string =>
    targets.map((target) => `'${target}', `).join('');
  // Build runs ['build'] when it names no targets.
  const property = (targets: readonly string[]): string =>
    `targets: [${list(targets)}'build']`;
  // `new Build` is `new Build()`.
  if (build.arguments === undefined) {
    return {
      targets: ['build'],
      index: build.getEnd(),
      insert: (targets) => `({ ${property(targets)} })`,
    };
  }
  const [options] = build.arguments;
  if (options === undefined) {
    return {
      targets: ['build'],
      index: build.getEnd() - 1,
      insert: (targets) => `{ ${property(targets)} }`,
    };
  }
  // A spread or a computed key may hold the targets.
  if (
    !ts.isObjectLiteralExpression(options) ||
    options.properties.some(
      (member) =>
        ts.isSpreadAssignment(member) || ts.isComputedPropertyName(member.name),
    )
  )
    return undefined;
  const named = options.properties.find(
    (member) =>
      member.name !== undefined &&
      (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
      member.name.text === 'targets',
  );
  if (named === undefined) {
    return {
      targets: ['build'],
      index: options.getStart(source) + 1,
      insert: (targets) => ` ${property(targets)},`,
    };
  }
  if (
    !ts.isPropertyAssignment(named) ||
    !ts.isArrayLiteralExpression(named.initializer)
  )
    return undefined;
  const { elements } = named.initializer;
  const texts = elements.filter(ts.isStringLiteral);
  if (texts.length < elements.length) return undefined;
  return {
    targets: texts.map(({ text }) => text),
    index: elements.pos,
    insert: list,
  };
}
