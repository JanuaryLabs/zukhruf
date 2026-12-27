import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import { intersects, satisfies, validRange } from 'semver';
import * as ts from 'typescript';

import { parsePin } from '../pin.ts';
import { freeName, identifierNames } from '../typescript-rewrite/free-name.ts';
import { addImported } from '../typescript-rewrite/manifest-dependencies.ts';
import {
  type Declaration,
  type Specifier,
  type UnfollowedUse,
  exportedName,
  quoted,
  readDeclaration,
  unfollowedUses,
} from '../typescript-rewrite/module-uses.ts';
import {
  deleteLines,
  importBindings,
  replaceNode,
} from '../typescript-rewrite/syntax.ts';
import {
  manifestsAbove,
  sourceFiles,
  updateJsonIfChanged,
  workspacePackageNames,
} from '../workspace.ts';

const name = 'move-test-collection-to-capricious';

/**
 * The first release of capricious in which assessor, run, datasets,
 * declarations and stages all depend on @capricious/collections. An older
 * one reads the test collection of @zukhruf/evals, whose classes are not
 * those of @capricious/collections, so `instanceof` tells them apart.
 */
export const COLLECTIONS_RELEASE = '0.1.104';

const SCOPE = '@capricious/';
const COLLECTIONS = '@capricious/collections';
const RANKING = '@zukhruf/evals/ranking';

/** The packages whose range @capricious/collections takes in a manifest, in order. */
const capricious = [
  '@capricious/assessor',
  '@capricious/cli',
  '@capricious/datasets',
  '@capricious/declarations',
  '@capricious/report',
  '@capricious/run',
  '@capricious/stages',
] as const;

/** The names that @zukhruf/evals/ranking no longer exports. */
const moved: ReadonlySet<string> = new Set([
  'BeirLayout',
  'BeirSplitOptions',
  'Corpus',
  'DepthPool',
  'Document',
  'HfDatasetLayout',
  'HfDatasetSplitOptions',
  'JsonQrelsLayout',
  'Layout',
  'MemoryCorpus',
  'Pair',
  'Pool',
  'QueryFormat',
  'SplitData',
  'TestCollection',
  'TextQuery',
  'Topics',
  'TopicsData',
  'TopicsWithQrels',
  'WhenText',
]);

/** The moved names that have another name in @capricious/collections. */
const renamed: ReadonlyMap<string, string> = new Map([
  ['HfDatasetLayout', 'MtebLayout'],
  ['HfDatasetSplitOptions', 'MtebSplitOptions'],
]);

/** The sections of a package.json that install a package: a pin there rises. */
const installing = ['dependencies', 'devDependencies'] as const;
/** The sections whose range is a contract of the package: it stays, and only has to admit the release. */
const contracts = ['peerDependencies', 'optionalDependencies'] as const;
const sections = [...installing, ...contracts] as const;

type Manifest = Partial<
  Record<(typeof sections)[number], Record<string, string>>
>;

/** RANKING in quotes inside the text of a string, after the names of its import when they stand there. */
const QUOTED = new RegExp(
  `(?:\\{(?<names>[^{}]*)\\}\\s*from\\s*)?\\\\?(?<quote>['"\`])${RegExp.escape(RANKING)}\\\\?\\k<quote>`,
  'g',
);

/** Why a RelevanceEvaluator needs a look, and the step to take by hand. */
const EVALUATOR = `which no longer takes a TestCollection, so it stays; where it gets one, make a RetrievalEvaluator from '${COLLECTIONS}' by hand.`;

/** What comes before the new name of a class or type in a file that holds that name already. */
const ALIAS = 'Capricious';

const and = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/** The next steps of the source files. */
interface SourceSteps {
  /** Each import and re-export that moved. */
  readonly moves: string[];
  /** Each place that stays, with the step to take by hand. */
  readonly byHand: string[];
}

/** A step to take by hand, with the place in the file that needs it. */
interface PlaceByHand {
  readonly start: number;
  readonly step: string;
}

/**
 * The test collection leaves @zukhruf/evals/ranking for
 * @capricious/collections, and HfDatasetLayout is MtebLayout there (#11270).
 * In each source file of the repo, an import or a re-export of a moved name
 * names @capricious/collections, and HfDatasetLayout and
 * HfDatasetSplitOptions become MtebLayout and MtebSplitOptions with each use
 * in the file, or CapriciousMtebLayout and CapriciousMtebSplitOptions where
 * the file holds the new name already; an alias stays, and a
 * re-export keeps the name that the file exported. Then each
 * `@capricious/*` pin below COLLECTIONS_RELEASE in dependencies and
 * devDependencies rises to it in its own style, but for a package that the
 * workspace holds itself, and the nearest package.json that declares a
 * package of capricious gets @capricious/collections at that package's range.
 * A range of another form, and a peer or optional range that does not admit
 * the release, stay, and each is a next step. A use whose names this cannot
 * know, an import inside a string, and each RelevanceEvaluator of a file that
 * imports TestCollection stay, and each is a next step with its file, its
 * line before the migration and the step to take by hand, as is each comment
 * that a split import loses. Each change is a next step too.
 */
export default async function moveTestCollectionToCapricious(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const steps: SourceSteps = { moves: [], byHand: [] };
  const importers: string[] = [];
  for (const path of sourceFiles(tree)) {
    if (path.split('/').includes('dist')) continue;
    const before = tree.read(path, 'utf8');
    if (!before?.includes(RANKING)) continue;
    const after = moveFile(path, before, steps);
    if (after === before) continue;
    tree.write(path, after);
    importers.push(path);
  }
  const held = workspacePackageNames(tree);
  const raised = raisePins(tree, held);
  const added = addCollections(tree, importers, held);
  await formatFiles(tree);
  return { nextSteps: [...steps.moves, ...steps.byHand, ...raised, ...added] };
}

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
              `${name}: ${path} ${section} ${dependency} ${range} does not require ${COLLECTIONS_RELEASE} or a newer release, so it stays; move it there by hand.`,
            );
            continue;
          }
          const raised = `${style}${COLLECTIONS_RELEASE}`;
          pins[dependency] = raised;
          steps.push(
            `${name}: ${path} ${dependency} ${range} -> ${raised}; run npm install`,
          );
        }
      for (const section of contracts)
        for (const [, dependency, range] of outdated(section))
          if (!satisfies(COLLECTIONS_RELEASE, range))
            steps.push(
              `${name}: ${path} ${section} ${dependency} ${range} does not admit ${COLLECTIONS_RELEASE}, so it stays; widen it by hand.`,
            );
    },
  );
  return steps;
}

/** Whether a range admits no version below COLLECTIONS_RELEASE. A tag, a path and a `workspace:` value name no version. */
function startsAtRelease(range: string): boolean {
  return (
    validRange(range) !== null &&
    !intersects(range, `<${COLLECTIONS_RELEASE}`, { includePrerelease: true })
  );
}

/**
 * Gives @capricious/collections to the nearest package.json up from each file
 * that declares a package of capricious, at a range of that package which
 * the release fits. A manifest with no such range gets a next step.
 */
function addCollections(
  tree: Tree,
  files: readonly string[],
  held: ReadonlySet<string>,
): string[] {
  const manifests = Map.groupBy(files, (file) =>
    manifestsAbove(tree, file).find((path) => {
      const manifest = readJson<Manifest>(tree, path);
      return [...capricious, COLLECTIONS].some((dependency) =>
        sections.some(
          (section) => manifest[section]?.[dependency] !== undefined,
        ),
      );
    }),
  );
  const add = (
    rangeOf: readonly [string, ...string[]],
    importers: readonly string[],
  ): string[] =>
    addImported(
      tree,
      name,
      { rangeOf, onto: COLLECTIONS, alongside: [] },
      new Map(importers.map((file) => [file, new Set([COLLECTIONS])])),
    );
  const undeclared = add(capricious, manifests.get(undefined) ?? []);
  const declared = [...manifests.keys()]
    .filter((path) => path !== undefined)
    .toSorted()
    .flatMap((path) => {
      const manifest = readJson<Manifest>(tree, path);
      if (
        sections.some(
          (section) => manifest[section]?.[COLLECTIONS] !== undefined,
        )
      )
        return [];
      const [first, ...others] = capricious.filter((dependency) =>
        fitsCollections(manifest, dependency, held),
      );
      return first === undefined
        ? [
            `${name}: ${path} does not declare ${COLLECTIONS}, which its code imports, and has no range of a package of capricious that fits it; add it at ${COLLECTIONS_RELEASE} or a newer release by hand.`,
          ]
        : add([first, ...others], manifests.get(path) ?? []);
    });
  return [...undeclared, ...declared];
}

/**
 * Whether COLLECTIONS can take the range that a manifest has for a package:
 * the first one, in the order that `addImported` reads the sections. The
 * range of a package that the workspace holds says nothing about the releases
 * on npm, so it fits only when the workspace holds COLLECTIONS too.
 */
function fitsCollections(
  { dependencies, devDependencies, peerDependencies }: Manifest,
  dependency: string,
  held: ReadonlySet<string>,
): boolean {
  const installed = dependencies?.[dependency] ?? devDependencies?.[dependency];
  const range = installed ?? peerDependencies?.[dependency];
  if (range === undefined) return false;
  if (held.has(dependency)) return held.has(COLLECTIONS);
  return (
    startsAtRelease(range) ||
    (installed === undefined && satisfies(COLLECTIONS_RELEASE, range))
  );
}

function moveFile(path: string, text: string, steps: SourceSteps): string {
  const source = ts.createSourceFile(
    `/${path}`,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const where = (position: number): string =>
    `${name}: ${path}:${source.getLineAndCharacterOfPosition(position).line + 1}`;
  const declarations = source.statements.flatMap(
    (statement) => readDeclaration(statement) ?? [],
  );
  const leaving = declarations.filter(
    (declaration) =>
      declaration.module.text === RANKING && movedNames(declaration).length > 0,
  );
  using service = languageService(source);
  const locals = localNames(source, service, declarations, leaving);
  for (const declaration of leaving)
    steps.moves.push(
      `${where(declaration.node.getStart(source))} ${declaration.form === 'import' ? 'imports' : 're-exports'} ${homes(movedNames(declaration).map(exportedName))}, no longer from '${RANKING}'`,
    );
  for (const [old, { local, start, clashes }] of locals)
    if (clashes)
      steps.moves.push(
        `${where(start)} imports ${newName(old)} of '${COLLECTIONS}' as ${local}, since the file names ${newName(old)} already`,
      );
  const moves = moveChanges(source, declarations, leaving, locals);
  const byHand = [
    ...placesByHand(source),
    ...lostComments(source, moves),
  ].toSorted((a, b) => a.start - b.start);
  steps.byHand.push(
    ...byHand.map(({ start, step }) => `${where(start)} ${step}`),
  );
  return applyChangesToString(text, [
    ...moves,
    ...renameUses(service, source, locals),
  ]);
}

/** The binding of a renamed class or type that a file imports under no alias. */
interface Renamed {
  /** Where the import binds the old name. */
  readonly start: number;
  /** The name that the file gives it after the migration. */
  readonly local: string;
  /** Whether that name is an alias, since the file holds the other already. */
  readonly clashes: boolean;
}

/**
 * The name of each renamed import after the migration, by its old name: the
 * name that the file imports it under from COLLECTIONS already, else its new
 * name; and an alias where the file holds the new name already, or where
 * something in the file shadows the import of it.
 */
function localNames(
  source: ts.SourceFile,
  service: ts.LanguageService,
  declarations: readonly Declaration[],
  leaving: readonly Declaration[],
): ReadonlyMap<string, Renamed> {
  const locals = new Map<string, Renamed>();
  const taken = identifierNames(source);
  const read = identifiers(source);
  const present = declarations
    .filter(
      ({ form, module }) => form === 'import' && module.text === COLLECTIONS,
    )
    .flatMap(names);
  const isShadowed = ({ name: imported }: Specifier): boolean => {
    const own = new Set(
      bindingUses(service, source, imported.getStart(source)).map(
        ({ textSpan }) => textSpan.start,
      ),
    );
    return read.get(imported.text)?.isSubsetOf(own) === false;
  };
  for (const { name: binding, propertyName } of leaving
    .filter(({ form }) => form === 'import')
    .flatMap(names)) {
    const to = renamed.get(binding.text);
    if (to === undefined || propertyName !== undefined) continue;
    const imported = present.find((element) => exportedName(element) === to);
    const local =
      imported === undefined || isShadowed(imported)
        ? freeName(to, ALIAS, taken)
        : imported.name.text;
    locals.set(binding.text, {
      start: binding.getStart(source),
      local,
      clashes: local !== (imported?.name.text ?? to),
    });
  }
  return locals;
}

/** Where each name stands as an identifier of the file, and in a JavaScript file also of its JSDoc, as identifierNames reads it. The names that another module gives (`{ here as … }` and a re-export) bind nothing in the file. */
function identifiers(
  source: ts.SourceFile,
): ReadonlyMap<string, ReadonlySet<number>> {
  const found = new Map<string, Set<number>>();
  const inJavaScript = (source.flags & ts.NodeFlags.JavaScriptFile) !== 0;
  const visit = (node: ts.Node): void => {
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
      return;
    if (ts.isImportSpecifier(node)) {
      visit(node.name);
      return;
    }
    if (ts.isIdentifier(node)) {
      const starts = found.get(node.text) ?? new Set<number>();
      found.set(node.text, starts.add(node.getStart(source)));
    }
    // getChildren gives the JSDoc of a node, and forEachChild leaves it out.
    if (inJavaScript)
      for (const child of node.getChildren(source)) visit(child);
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function names({ elements }: Declaration): readonly Specifier[] {
  return elements;
}

function movedNames(declaration: Declaration): Specifier[] {
  return names(declaration).filter(hasMoved);
}

function hasMoved(element: Specifier): boolean {
  return moved.has(exportedName(element));
}

/** Whether each moved name of a declaration is only a type. */
function movesTypes(declaration: Declaration): boolean {
  return movedNames(declaration).every((element) =>
    ts.isTypeOnlyImportOrExportDeclaration(element),
  );
}

/**
 * Moves the names of the declarations that leave RANKING, those that move
 * only types apart from the others, into the declaration of COLLECTIONS of
 * their form that the file has; else into the first of them that holds only
 * moved names, which then names COLLECTIONS; else into a new declaration
 * after the first of them.
 */
function moveChanges(
  source: ts.SourceFile,
  declarations: readonly Declaration[],
  leaving: readonly Declaration[],
  locals: ReadonlyMap<string, Renamed>,
): StringChange[] {
  const changes: StringChange[] = [];
  const values = new Set(
    leaving
      .filter(({ form }) => form === 'import')
      .flatMap(movedNames)
      .filter((element) => !ts.isTypeOnlyImportOrExportDeclaration(element))
      .map((element) => boundName(element, locals)),
  );
  const collections = declarations
    .filter(({ module }) => module.text === COLLECTIONS)
    .map((declaration) => {
      const marked = importAsValues(source, declaration, values);
      changes.push(...marked);
      return marked.length === 0
        ? declaration
        : { ...declaration, typeOnly: false };
    });
  const groups = Map.groupBy(
    leaving,
    (declaration) =>
      `${declaration.form}${movesTypes(declaration) ? ' type' : ''}`,
  );
  for (const group of groups.values()) {
    const [first] = group;
    if (first === undefined) continue;
    const types = movesTypes(first);
    const present = collections.filter(({ form }) => form === first.form);
    const target =
      present.find(({ typeOnly }) => typeOnly === types) ??
      present.find(({ typeOnly }) => !typeOnly) ??
      group.find((declaration) => names(declaration).every(hasMoved));
    const joining = group.filter((declaration) => declaration !== target);
    for (const declaration of joining)
      changes.push(...removeMoved(source, declaration));
    if (target?.module.text === RANKING) {
      replaceNode(
        changes,
        source,
        target.module,
        quoted(target.module, COLLECTIONS),
      );
      for (const element of target.elements)
        if (renamed.has(exportedName(element)))
          replaceNode(
            changes,
            source,
            element,
            specifier(element, target.typeOnly, locals),
          );
    }
    const bound = new Set(
      present.flatMap(names).map((element) => element.name.text),
    );
    const joined = joining
      .flatMap(movedNames)
      .filter((element) => !bound.has(boundName(element, locals)))
      .map((element) => specifier(element, target?.typeOnly ?? types, locals));
    if (target === undefined)
      changes.push({
        type: ChangeType.Insert,
        index: first.node.getEnd(),
        text: `\n${first.form}${types ? ' type' : ''} { ${joined.join(', ')} } from ${quoted(first.module, COLLECTIONS)};`,
      });
    else if (joined.length > 0)
      changes.push({
        type: ChangeType.Insert,
        index: target.last.getEnd(),
        text: joined.map((each) => `, ${each}`).join(''),
      });
  }
  return changes;
}

/**
 * Makes an import that binds one of `values` only as a type bind it as a
 * value, since a second import would bind its name twice: an `import type`
 * becomes an import whose other names each read `type`.
 */
function importAsValues(
  source: ts.SourceFile,
  declaration: Declaration,
  values: ReadonlySet<string>,
): StringChange[] {
  if (declaration.form !== 'import') return [];
  const { clause, typeOnly, elements } = declaration;
  const isValue = (element: ts.ImportSpecifier): boolean =>
    values.has(element.name.text);
  if (!typeOnly)
    return elements
      .filter((element) => element.isTypeOnly && isValue(element))
      .map((element) => removeMarker(source, element));
  if (!elements.some(isValue)) return [];
  const start = clause.getStart(source);
  return [
    {
      type: ChangeType.Delete,
      start,
      length: source.text.indexOf('{', start) - start,
    },
    ...elements
      .filter((element) => !isValue(element))
      .map((element) => ({
        type: ChangeType.Insert as const,
        index: element.getStart(source),
        text: 'type ',
      })),
  ];
}

/** Takes the word `type` from the start of a specifier. */
function removeMarker(source: ts.SourceFile, element: Specifier): StringChange {
  const start = element.getStart(source);
  const end = (element.propertyName ?? element.name).getStart(source);
  return { type: ChangeType.Delete, start, length: end - start };
}

/**
 * Takes the moved names out of a declaration, which goes with its last name.
 * When each name that stays is a type, the declaration reads `type` itself,
 * so it loads no module when it runs.
 */
function removeMoved(
  source: ts.SourceFile,
  declaration: Declaration,
): StringChange[] {
  const { form, node, typeOnly } = declaration;
  const elements: readonly Specifier[] = declaration.elements;
  const kept = elements.filter((element) => !hasMoved(element));
  const lastKept = kept.at(-1);
  if (lastKept === undefined) return [deleteLines(source, node)];
  const changes: StringChange[] = [];
  const remove = (start: number, end: number): void => {
    changes.push({ type: ChangeType.Delete, start, length: end - start });
  };
  for (const [index, element] of elements.entries()) {
    if (!hasMoved(element)) continue;
    const next = elements[index + 1];
    remove(
      afterComment(source, element.getFullStart()),
      next === undefined
        ? afterComments(source, declaration.elements.end)
        : afterComment(source, next.getFullStart()),
    );
  }
  const afterKept = elements[elements.indexOf(lastKept) + 1];
  // A list with no trailing comma keeps none after its new last name.
  if (afterKept !== undefined && !declaration.elements.hasTrailingComma)
    remove(afterKept.getFullStart() - 1, afterKept.getFullStart());
  if (!typeOnly && kept.every(({ isTypeOnly }) => isTypeOnly)) {
    changes.push({
      type: ChangeType.Insert,
      index: node.getStart(source) + form.length,
      text: ' type',
    });
    for (const element of kept) changes.push(removeMarker(source, element));
  }
  return changes;
}

/** The end of the comments on the rest of the line at `position`, which are on the name before it; `position` itself when code follows them on the line, since they are on that code. */
function afterComment(source: ts.SourceFile, position: number): number {
  const end = ts.getTrailingCommentRanges(source.text, position)?.at(-1)?.end;
  return end !== undefined && /^[^\S\n]*(?:\n|$)/.test(source.text.slice(end))
    ? end
    : position;
}

/** The end of the comments between the last name of a declaration, which ends at `position`, and its closing brace; `position` itself when there is none. */
function afterComments(source: ts.SourceFile, position: number): number {
  const comments = [
    ...(ts.getTrailingCommentRanges(source.text, position) ?? []),
    ...(ts.getLeadingCommentRanges(source.text, position) ?? []),
  ];
  return comments.at(-1)?.end ?? position;
}

/** A next step for each comment in the text that `changes` delete. */
function lostComments(
  source: ts.SourceFile,
  changes: readonly StringChange[],
): PlaceByHand[] {
  return changes
    .filter((change) => change.type === ChangeType.Delete)
    .flatMap(({ start, length }) => {
      const lost: PlaceByHand[] = [];
      const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        false,
        source.languageVariant,
        source.text,
        undefined,
        start,
        length,
      );
      for (
        let token = scanner.scan();
        token !== ts.SyntaxKind.EndOfFileToken;
        token = scanner.scan()
      )
        if (
          token === ts.SyntaxKind.SingleLineCommentTrivia ||
          token === ts.SyntaxKind.MultiLineCommentTrivia
        )
          lost.push({
            start: scanner.getTokenStart(),
            step: `has the comment ${scanner.getTokenText().trim()} on a name that moves, and the new import does not take it; put it there by hand.`,
          });
      return lost;
    });
}

/** The name a moved specifier binds, or exports from the file, after the migration. */
function boundName(
  element: Specifier,
  locals: ReadonlyMap<string, Renamed>,
): string {
  const { text } = element.name;
  return ts.isImportSpecifier(element) && element.propertyName === undefined
    ? (locals.get(text)?.local ?? text)
    : text;
}

/** The text of a moved specifier in a declaration that is `type` itself or not. */
function specifier(
  element: Specifier,
  typeOnly: boolean,
  locals: ReadonlyMap<string, Renamed>,
): string {
  const imported = newName(exportedName(element));
  const bound = boundName(element, locals);
  const text = imported === bound ? imported : `${imported} as ${bound}`;
  return !typeOnly && ts.isTypeOnlyImportOrExportDeclaration(element)
    ? `type ${text}`
    : text;
}

function newName(old: string): string {
  return renamed.get(old) ?? old;
}

/** Gives each use in the file of a renamed class or type the name that its import binds after the migration. */
function renameUses(
  service: ts.LanguageService,
  source: ts.SourceFile,
  locals: ReadonlyMap<string, Renamed>,
): StringChange[] {
  return [...locals.values()].flatMap(({ start, local }) =>
    bindingUses(service, source, start)
      .filter(({ textSpan }) => textSpan.start !== start)
      .flatMap(({ textSpan, prefixText = '', suffixText = '' }) => [
        { type: ChangeType.Delete as const, ...textSpan },
        {
          type: ChangeType.Insert as const,
          index: textSpan.start,
          text: `${prefixText}${local}${suffixText}`,
        },
      ]),
  );
}

/**
 * The binding that an import makes at `start`, and each use of it in the
 * file. TypeScript's own rename finds them: it leaves a local that shadows
 * the import, and keeps the key of a shorthand property and the name of a
 * local export.
 */
function bindingUses(
  service: ts.LanguageService,
  source: ts.SourceFile,
  start: number,
): readonly ts.RenameLocation[] {
  return (
    service.findRenameLocations(source.fileName, start, false, false, {
      providePrefixAndSuffixTextForRename: true,
    }) ?? []
  );
}

/** TypeScript's language service over the one file, whose imports are not followed. */
function languageService(
  source: ts.SourceFile,
): ts.LanguageService & Disposable {
  const own = (file: string): boolean => file === source.fileName;
  const service = ts.createLanguageService({
    getCompilationSettings: () => ({
      allowJs: true,
      noLib: true,
      noResolve: true,
      types: [],
    }),
    getCurrentDirectory: () => '/',
    getDefaultLibFileName: ts.getDefaultLibFileName,
    getScriptFileNames: () => [source.fileName],
    getScriptVersion: () => '1',
    getScriptSnapshot: (file) =>
      own(file) ? ts.ScriptSnapshot.fromString(source.text) : undefined,
    fileExists: own,
    readFile: (file) => (own(file) ? source.text : undefined),
  });
  return Object.assign(service, {
    [Symbol.dispose]: () => {
      service.dispose();
    },
  });
}

/**
 * Each use of RANKING that the move of the named imports cannot follow, and
 * each RelevanceEvaluator of a file that reads TestCollection, since it no
 * longer takes one.
 */
function placesByHand(source: ts.SourceFile): PlaceByHand[] {
  const uses = unfollowedUses(source, new Set([RANKING]));
  const bindings = importBindings(
    source,
    new Map([
      [RANKING, new Set(['RelevanceEvaluator', 'TestCollection'])],
      [COLLECTIONS, new Set(['TestCollection'])],
    ]),
  );
  const collects =
    bindings.values().some((each) => each === 'TestCollection') ||
    uses.some(
      (use) => use.kind === 'namespace-read' && use.name === 'TestCollection',
    );
  const places = uses.flatMap((use) => stepsByHand(use, collects));
  if (!collects) return places;
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      bindings.get(node.expression.text) === 'RelevanceEvaluator'
    )
      places.push({
        start: node.getStart(source),
        step: `makes a RelevanceEvaluator, ${EVALUATOR}`,
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return places;
}

/** What a use of RANKING that stays does, and the step to take by hand; none when it reads no moved name. */
function stepsByHand(use: UnfollowedUse, collects: boolean): PlaceByHand[] {
  const { start } = use;
  const unknown = (what: string): PlaceByHand[] => [
    {
      start,
      step: `${what}, so it stays; where it reads one of them, import ${homes([...moved])} by hand.`,
    },
  ];
  switch (use.kind) {
    case 'import-call':
      return unknown(`loads '${RANKING}' with import()`);
    case 'namespace-import':
      return unknown(`imports '${RANKING}' as a namespace`);
    case 'namespace-read':
      // The step of the namespace import covers each moved name.
      return collects && use.name === 'RelevanceEvaluator'
        ? [
            {
              start,
              step: `reads RelevanceEvaluator through a namespace import of '${RANKING}', ${EVALUATOR}`,
            },
          ]
        : [];
    case 'export-star':
      return unknown(`re-exports every name of '${RANKING}'`);
    case 'import-type':
      return unknown(`names '${RANKING}' in a type`);
    case 'import-type-read':
      return moved.has(use.name)
        ? [
            {
              start,
              step: `names ${use.name} as import('${RANKING}').${use.name}, so it stays; import ${homes([use.name])} by hand.`,
            },
          ]
        : [];
    case 'string':
      return textSteps(use.node, unknown);
    case 'nested-declaration':
    case 'jsdoc-import': {
      const read = use.names.filter((each) => moved.has(each));
      const place =
        use.kind === 'jsdoc-import'
          ? 'a JSDoc @import'
          : 'a declare module block';
      return read.length === 0
        ? []
        : [
            {
              start,
              step: `names ${and.format(read)} of '${RANKING}' in ${place}, so it stays; import ${homes(read)} by hand.`,
            },
          ];
    }
    case 'types-reference':
      return unknown(
        `loads the types of '${RANKING}' with a reference directive`,
      );
  }
}

/** The steps of each quoted RANKING in a text, at its own line. A text that names it in prose has none, nor has an import of names that stay. */
function textSteps(
  node: ts.Node,
  unknown: (what: string) => PlaceByHand[],
): PlaceByHand[] {
  return [...node.getText().matchAll(QUOTED)].flatMap(({ index, groups }) => {
    const listed = groups?.['names'];
    if (listed === undefined) return unknown(`names '${RANKING}' in a string`);
    const words = new Set(listed.replaceAll('\\n', ' ').split(/\W+/));
    const read = [...moved.intersection(words)].toSorted();
    return read.length === 0
      ? []
      : [
          {
            start: node.getStart() + index,
            step: `imports ${and.format(read)} from '${RANKING}' in a string, so it stays; import ${homes(read)} by hand.`,
          },
        ];
  });
}

/** Moved names as COLLECTIONS exports them, with the module: `Corpus and MtebLayout (the new name of HfDatasetLayout) from '…'`. */
function homes(names: readonly string[]): string {
  const listed = names.map((old) => {
    const to = renamed.get(old);
    return to === undefined ? old : `${to} (the new name of ${old})`;
  });
  return `${and.format(listed)} from '${COLLECTIONS}'`;
}
