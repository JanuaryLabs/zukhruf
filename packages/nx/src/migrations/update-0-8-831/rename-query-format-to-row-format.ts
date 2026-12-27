import {
  type Tree,
  applyChangesToString,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import { intersects, satisfies, validRange } from 'semver';
import * as ts from 'typescript';

import { parsePin } from '../pin.ts';
import {
  ExportRename,
  type Renamed,
  type Unfollowed,
} from '../typescript-rewrite/export-rename.ts';
import { StaySteps } from '../typescript-rewrite/stay-steps.ts';
import {
  sourceFiles,
  updateJsonIfChanged,
  workspacePackageNames,
} from '../workspace.ts';

const name = 'rename-query-format-to-row-format';

/** The first release of capricious in which @capricious/collections exports RowFormat, and no longer QueryFormat. */
export const ROW_FORMAT_RELEASE = '0.1.105';

const SCOPE = '@capricious/';
const COLLECTIONS = '@capricious/collections';
const OLD = 'QueryFormat';
const NEW = 'RowFormat';

const names = new Map([[OLD, NEW]]);
const rename = new ExportRename({ module: COLLECTIONS, names });
const stays = new StaySteps({ module: COLLECTIONS, names });

/** The sections of a package.json that install a package: a pin there rises. */
const installing = ['dependencies', 'devDependencies'] as const;
/** The sections whose range is a contract of the package: it stays, and only has to admit the release. */
const contracts = ['peerDependencies', 'optionalDependencies'] as const;

type Manifest = Partial<
  Record<
    (typeof installing)[number] | (typeof contracts)[number],
    Record<string, string>
  >
>;

/** A next step, and where its place starts in the text of the file. */
interface Step {
  readonly start: number;
  readonly text: string;
}

/**
 * QueryFormat of @capricious/collections is RowFormat, since a document has
 * one too (#11571). In each source file of the repo, an import of it takes
 * the new name with each use in the file, and so does each read through a
 * namespace, an import() or a type import(). An alias stays, a re-export
 * keeps the name that the file exported, and the import keeps the old name as
 * an alias where the file holds the new one already. Then each
 * `@capricious/*` pin below ROW_FORMAT_RELEASE in dependencies and
 * devDependencies rises to it in its own style, but for a package that the
 * workspace holds itself. A place where a reader of the module can be out of
 * sight, a range of another form, and a peer or optional range that does not
 * admit the release stay. Each change is a next step, and so is each place
 * that stays, with its line before the migration and the step to take by hand.
 */
export default async function renameQueryFormatToRowFormat(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const renames: string[] = [];
  const byHand: string[] = [];
  for (const path of sourceFiles(tree)) {
    if (path.split('/').includes('dist')) continue;
    const before = tree.read(path, 'utf8');
    if (!before?.includes(COLLECTIONS)) continue;
    const source = ts.createSourceFile(
      `/${path}`,
      before,
      ts.ScriptTarget.Latest,
      true,
    );
    const atLine = ({ start, text }: Step): string =>
      `${name}: ${path}:${source.getLineAndCharacterOfPosition(start).line + 1} ${text}`;
    const result = rename.in(source);
    renames.push(...result.renamed.flatMap(renameSteps).map(atLine));
    byHand.push(...result.unfollowed.map(stepByHand).map(atLine));
    if (result.renamed.length > 0)
      tree.write(path, applyChangesToString(before, result.changes()));
  }
  const raised = raisePins(tree, workspacePackageNames(tree));
  await formatFiles(tree);
  return { nextSteps: [...renames, ...byHand, ...raised] };
}

/** What the file now reads in place of QueryFormat. */
function renameSteps(fact: Renamed): Step[] {
  switch (fact.form) {
    case 'import':
      return [
        {
          start: fact.specifier.start,
          text: `imports ${NEW} from '${COLLECTIONS}' in place of ${OLD}${renamedUses(fact.uses.length)}`,
        },
      ];
    case 'aliased-import':
      return [
        {
          start: fact.specifier.start,
          text: `imports ${fact.alias === NEW ? NEW : `${NEW} as ${fact.alias}`} from '${COLLECTIONS}' in place of ${OLD}`,
        },
      ];
    case 'kept-import':
      return [
        {
          start: fact.specifier.start,
          text: `imports ${NEW} of '${COLLECTIONS}' as ${OLD}, since the file names ${NEW} already`,
        },
      ];
    case 're-export':
      return [
        {
          start: fact.specifier.start,
          text: `re-exports ${NEW} of '${COLLECTIONS}' as ${fact.exported}, the name the file exported`,
        },
      ];
    case 'namespace-read':
      return fact.uses.map(({ start }) => ({
        start,
        text: `reads ${NEW} of '${COLLECTIONS}' in place of ${OLD}`,
      }));
    case 'augmentation':
      return fact.uses.map(({ start }) => ({
        start,
        text: `declares ${NEW} of '${COLLECTIONS}' in place of ${OLD}`,
      }));
  }
}

function renamedUses(count: number): string {
  if (count === 0) return '';
  return `, and renames its ${count} ${count === 1 ? 'use' : 'uses'} in the file`;
}

function stepByHand(place: Unfollowed): Step {
  const { what, step } = stays.for(place);
  return {
    start: place.start,
    text: `${what}, so it stays; ${step} by hand.`,
  };
}

// raisePins, raiseManifestPins and startsAtRelease are copied from
// ../update-0-8-828/move-test-collection-to-capricious.ts
// (docs/copied-code.md): mirror each fix in both files.

/** Raises the `@capricious/*` pins of each package.json of the repo that Git does not ignore, and gives a next step for each, and for each range that it cannot raise. */
function raisePins(tree: Tree, held: ReadonlySet<string>): string[] {
  const paths: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    const parts = path.split('/');
    if (
      parts.at(-1) === 'package.json' &&
      !parts.includes('dist') &&
      tree.read(path, 'utf8')?.includes(SCOPE)
    )
      paths.push(path);
  });
  return paths
    .toSorted()
    .flatMap((path) => raiseManifestPins(tree, path, held));
}

/** Raises the pins of one manifest, each in its own section and style. */
function raiseManifestPins(
  tree: Tree,
  path: string,
  held: ReadonlySet<string>,
): string[] {
  const steps: string[] = [];
  updateJsonIfChanged(
    tree,
    path,
    readJson<Manifest>(tree, path),
    (manifest) => {
      const outdated = (
        section: keyof Manifest,
      ): [
        pins: Record<string, string>,
        dependency: string,
        range: string,
      ][] => {
        const pins = manifest[section] ?? {};
        return Object.entries(pins)
          .filter(
            ([dependency, range]) =>
              dependency.startsWith(SCOPE) &&
              !held.has(dependency) &&
              !startsAtRelease(range),
          )
          .map(([dependency, range]) => [pins, dependency, range]);
      };
      for (const section of installing)
        for (const [pins, dependency, range] of outdated(section)) {
          const style = parsePin(range)?.operator;
          if (style === undefined) {
            steps.push(
              `${name}: ${path} ${section} ${dependency} ${range} does not require ${ROW_FORMAT_RELEASE} or a newer release, so it stays; move it there by hand.`,
            );
            continue;
          }
          const raised = `${style}${ROW_FORMAT_RELEASE}`;
          pins[dependency] = raised;
          steps.push(
            `${name}: ${path} ${dependency} ${range} -> ${raised}; run npm install`,
          );
        }
      for (const section of contracts)
        for (const [, dependency, range] of outdated(section))
          if (!satisfies(ROW_FORMAT_RELEASE, range))
            steps.push(
              `${name}: ${path} ${section} ${dependency} ${range} does not admit ${ROW_FORMAT_RELEASE}, so it stays; widen it by hand.`,
            );
    },
  );
  return steps;
}

/** Whether a range admits no version below ROW_FORMAT_RELEASE. A tag, a path and a `workspace:` value name no version. */
function startsAtRelease(range: string): boolean {
  return (
    validRange(range) !== null &&
    !intersects(range, `<${ROW_FORMAT_RELEASE}`, { includePrerelease: true })
  );
}
