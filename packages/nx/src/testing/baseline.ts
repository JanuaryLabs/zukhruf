// Compares the workspace of an old release, moved by the migrations, with the
// workspace that the generators write now (ADR 0017 decision 6). It all runs in
// a virtual Tree: no install, no child process and no network.
import assert from 'node:assert/strict';
import { basename, join, resolve } from 'node:path';
import { diff } from 'node:util';

import { type Tree, parseJson, readJsonFile } from '@nx/devkit';
import { type Options, format, getFileInfo } from 'prettier';
import { compare, gt, validRange } from 'semver';
import { parse } from 'yaml';

import { composePath } from '../generators/compose.ts';
import { changes, generatorTree } from './generator-tree.ts';
import { restoreDefaultPorts } from './restore-default-ports.ts';

const packageRoot = resolve(import.meta.dirname, '..', '..');

/** The text of each file of a workspace, by its path from the root. */
export type Files = ReadonlyMap<string, string>;

/** The files that the generators of one release of @zukhruf/nx wrote. */
export interface Baseline {
  release: string;
  files: Files;
}

/** An entry of migrations.json, with its name. */
export interface Migration {
  name: string;
  /** The release writes it into an entry that has none. */
  version?: string;
  implementation: string;
}

/** A file that only one of the two workspaces has. */
export interface FileDifference {
  kind: 'file';
  file: string;
  onlyIn: 'migrated' | 'fresh';
}

/**
 * A place where the two texts of a file differ, and the value of each side. A
 * side that lacks the place is undefined.
 */
export interface PlaceDifference {
  kind: 'place';
  file: string;
  place: string;
  migrated: string | undefined;
  fresh: string | undefined;
}

export type Difference = FileDifference | PlaceDifference;

/**
 * A difference as `differences` gives it, with what a failure prints for each
 * side: the value, and for a line also its numbers, which no row states.
 */
export type FoundDifference =
  | FileDifference
  | (PlaceDifference & {
      printed: { migrated: string | undefined; fresh: string | undefined };
    });

/**
 * A difference that stays, and why no migration removes it. Any other
 * difference at the same place still fails.
 */
export type AcceptedDifference = Difference & { why: string };

/** What one side has at a place: the value to compare, and its print. */
interface Fact {
  value: string;
  printed: string;
}

/** What is compared of one file: a fact for each place. */
type Facts = ReadonlyMap<string, Fact>;

/** The facts whose value says all there is to print. */
const plainFacts = (values: Iterable<readonly [string, string]>): Facts =>
  new Map(
    Array.from(values, ([place, value]) => [place, { value, printed: value }]),
  );

/**
 * The text of each file, without its mode. So a hook of .husky/ that a
 * migration writes again without its mode 755 is not seen, though git skips a
 * hook that is not executable. The committed baselines hold no mode.
 */
function readFiles(tree: Tree): Files {
  const files = new Map<string, string>();
  for (const [path, content] of changes(tree)) {
    if (content !== undefined) files.set(path, content);
  }
  return files;
}

/**
 * The files that `generate` writes now in a new workspace, with no drawn port. The install that a
 * generator returns as its callback never runs.
 */
export async function fresh(
  generate: (tree: Tree) => Promise<unknown>,
): Promise<Files> {
  const tree = generatorTree();
  await generate(tree);
  restoreDefaultPorts(tree);
  return readFiles(tree);
}

/** The entries of migrations.json, in the order of the file. */
export function readMigrations(): Migration[] {
  const { generators } = readJsonFile<{
    generators: Record<string, Omit<Migration, 'name'>>;
  }>(join(packageRoot, 'migrations.json'));
  return Object.entries(generators).map(([name, migration]) => ({
    name,
    ...migration,
  }));
}

/** The migrations that `nx migrate` runs on a workspace of `release`, in its order. */
export function migrationsAbove(
  release: string,
  migrations: readonly Migration[],
): Migration[] {
  const numbered = migrations.flatMap(({ version, ...migration }) =>
    version !== undefined && gt(version, release)
      ? [{ ...migration, version }]
      : [],
  );
  return [
    ...numbered.toSorted((a, b) => compare(a.version, b.version)),
    ...migrations.filter(({ version }) => version === undefined),
  ];
}

function exportsGenerator(
  module: unknown,
): module is { default: (tree: Tree, options: object) => unknown } {
  return (
    typeof module === 'object' &&
    module !== null &&
    'default' in module &&
    typeof module.default === 'function'
  );
}

/**
 * The files of `baseline` after each migration above its release, with no drawn port. The
 * packageJsonUpdates of migrations.json do not run: they move only versions,
 * which `differences` leaves out.
 */
export async function migrated(baseline: Baseline): Promise<Files> {
  const tree = generatorTree();
  for (const path of changes(tree).keys()) tree.delete(path);
  for (const [path, content] of baseline.files) tree.write(path, content);
  for (const { name, implementation } of migrationsAbove(
    baseline.release,
    readMigrations(),
  )) {
    const source = implementation
      .replace(/^\.\/dist\//, './src/')
      .replace(/\.js$/, '.ts');
    const module: unknown = await import(join(packageRoot, source));
    if (!exportsGenerator(module)) {
      throw new TypeError(`${name}: ${source} exports no generator.`);
    }
    // Nx gives a migration no options (execute-migration.js `fn(host, {})`).
    await module.default(tree, {});
  }
  restoreDefaultPorts(tree);
  return readFiles(tree);
}

// A command is the repo's to change after the generator wrote it (ADR 0017
// decision 4), and a migration that rewrites one has its own test. These files hold targets.
const targetFiles = new Set(['nx.json', 'package.json', 'project.json']);
const commandKeys = new Set(['command', 'commands']);

const versionSections = new Set([
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'overrides',
]);

/**
 * Each leaf of `value` at its path. An object or a list with nothing in it to
 * compare is a leaf too, so one that a side lacks is a difference.
 */
function leaves(
  value: unknown,
  path: string,
  leftOut: ReadonlySet<string>,
  into: Map<string, string>,
): Map<string, string> {
  const before = into.size;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      leaves(item, `${path}[${index}]`, leftOut, into);
    }
    if (into.size === before) into.set(path, '[]');
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (leftOut.has(key)) continue;
      leaves(item, `${path}.${key}`, leftOut, into);
    }
    if (into.size === before) into.set(path, '{}');
  } else {
    into.set(path, JSON.stringify(value));
  }
  return into;
}

/**
 * The leaf of a dependency without its version, which is a semver range. What
 * says which package or source it is stays: the name in an alias
 * (`npm:typescript@`), `workspace:`, a reference (`$hono`), a path, a URL.
 */
function withoutVersion(leaf: string): string {
  return leaf.replace(
    /^"((?:npm:@?[^@]+@|workspace:)?)([^"]*)"$/,
    (whole: string, source: string, version: string) =>
      validRange(version) === null ? whole : `${source}a version`,
  );
}

/**
 * The names of the conditions in `exports`, in their order, because Node takes
 * the first condition that matches. The order of subpaths has no meaning.
 */
function conditionOrders(
  value: unknown,
  path: string,
  into: Map<string, string>,
): void {
  if (typeof value !== 'object' || value === null) return;
  const conditions = Object.keys(value).filter((key) => !key.startsWith('.'));
  if (conditions.length > 1) {
    into.set(`${path} conditions`, conditions.join(', '));
  }
  for (const [key, item] of Object.entries(value)) {
    conditionOrders(item, `${path}.${key}`, into);
  }
}

function jsonFacts(file: string, text: string): Facts {
  const name = basename(file);
  const leftOut = targetFiles.has(name) ? commandKeys : new Set<string>();
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(parseJson<object>(text))) {
    const section = leaves(value, key, leftOut, new Map());
    const versions = name === 'package.json' && versionSections.has(key);
    for (const [place, leaf] of section) {
      values.set(place, versions ? withoutVersion(leaf) : leaf);
    }
    if (name === 'package.json' && key === 'exports') {
      conditionOrders(value, key, values);
    }
  }
  return plainFacts(values);
}

const linePlace = (line: string) => `line ${JSON.stringify(line)}`;

const lineCount = (lines: readonly unknown[]) =>
  lines.length === 1 ? 'a line' : `${lines.length} lines`;

/**
 * How often an ignore or env file holds each line, without the random secret, the
 * order of the profiles of Compose and the empty lines, which mean nothing in
 * either. The order is left out, so one
 * that has a meaning is not compared: `!.env.example` before or after `.env*`
 * in an ignore file, and two values of one key in an env file. The order of the
 * conditions in `exports` is the third such order, and it is compared
 * (`conditionOrders`).
 */
function lineSetFacts(text: string): Facts {
  const lines = text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) =>
      line
        .replace(/^BETTER_AUTH_SECRET=.+$/, 'BETTER_AUTH_SECRET=<generated>')
        .replace(
          /^(COMPOSE_PROFILES=)(.+)$/,
          (_, key: string, profiles: string) =>
            `${key}${profiles.split(',').toSorted().join(',')}`,
        ),
    );
  return plainFacts(
    Array.from(Map.groupBy(lines, linePlace), ([place, same]) => [
      place,
      lineCount(same),
    ]),
  );
}

/**
 * The values of compose.yml, and how often it has each comment. The order of
 * its services and keys has no meaning, and it is the order in which the
 * generators and the migrations ran.
 */
function composeFacts(text: string): Facts {
  const comments = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('#'));
  return plainFacts([
    ...leaves(parse(text), 'compose', new Set(), new Map()),
    ...Map.groupBy(comments, linePlace)
      .entries()
      .map(([place, same]) => [place, lineCount(same)] as const),
  ]);
}

interface NumberedLine {
  text: string;
  number: number;
}

/** A line that the other text lacks, or has elsewhere. */
interface ChangedLine extends NumberedLine {
  /** How many lines above it both texts have. */
  sharedAbove: number;
}

type ChangedLines = ReadonlyMap<string, readonly ChangedLine[]>;

/**
 * What one text has at each of its changed lines: how many there are, or, for a
 * line that the other text has elsewhere, how many of the lines that both texts
 * have it stands below, from the higher of the two. A line number would change
 * with each unrelated line above, so it is only printed.
 */
function changedLineFacts(own: ChangedLines, other: ChangedLines): Facts {
  return new Map(
    Array.from(own, ([place, lines]) => {
      const numbers = lines.map(({ number }) => number).join(', ');
      const elsewhere = other.get(place);
      if (elsewhere === undefined) {
        const value = lineCount(lines);
        return [place, { value, printed: `${value} (line ${numbers})` }];
      }
      const highest = Math.min(
        ...[...lines, ...elsewhere].map(({ sharedAbove }) => sharedAbove),
      );
      const down = lines.map(({ sharedAbove }) => sharedAbove - highest);
      const value = `${down.join(', ')} shared lines down`;
      return [place, { value, printed: `${value} (line ${numbers})` }];
    }),
  );
}

const numberedLines = (text: string): NumberedLine[] =>
  text
    .replace(/\n$/, '')
    .split('\n')
    .map((line, index) => ({ text: line, number: index + 1 }));

/** The lines that only one text has, or that the two have in another order. */
function lineFacts(
  migratedAll: readonly NumberedLine[],
  freshAll: readonly NumberedLine[],
): [Facts, Facts] {
  // util.diff throws for two empty lists (Node 26.15.0).
  if (migratedAll.length === 0 && freshAll.length === 0) {
    return [new Map(), new Map()];
  }
  const migratedLines: ChangedLine[] = [];
  const freshLines: ChangedLine[] = [];
  let sharedAbove = 0;
  for (const [operation] of diff(
    migratedAll.map(({ text }) => text),
    freshAll.map(({ text }) => text),
  )) {
    if (operation === 0) {
      sharedAbove += 1;
      continue;
    }
    // util.diff gives 1 to a line that only its first text has, and -1 to one
    // that only its second has.
    const [all, side] =
      operation === 1 ? [migratedAll, migratedLines] : [freshAll, freshLines];
    const line = all[sharedAbove + side.length];
    assert.ok(line);
    side.push({ ...line, sharedAbove });
  }
  const byPlace = (lines: ChangedLine[]) =>
    Map.groupBy(lines, ({ text }) => linePlace(text));
  const before = byPlace(migratedLines);
  const after = byPlace(freshLines);
  return [changedLineFacts(before, after), changedLineFacts(after, before)];
}

/** A LICENSE without the year in its copyright line: init writes the current one. */
const withoutYear = (license: string) =>
  license.replace(/^( *Copyright (?:\(c\) )?)\d{4}(?= )/m, '$1<year>');

/** Whether a file is compared by its JSON values, whatever its layout. */
const holdsJson = (file: string) =>
  file.endsWith('.json') || basename(file) === '.prettierrc';

/** A file as a generator or a migration wrote it, and after Prettier. */
interface ComparedFile {
  written: string;
  formatted: string;
}

/**
 * The files as Prettier writes them with the .prettierrc of their own
 * workspace. A workspace without one stays as it is, as with formatFiles of Nx.
 *
 * A real workspace is formatted after its migrations, but the migrated side is
 * not here: after react-app its .prettierrc names prettier-plugin-tailwindcss,
 * which this repo does not install, so each later formatFiles only warns. This
 * leaves that plugin out, on both sides. It also leaves out the `overrides` of
 * .prettierrc, because `format` does not apply them.
 *
 * The cost: a migration that forgets formatFiles is not seen here, though
 * `nx migrate --run-migrations` formats nothing itself. The test of each
 * migration must see it. Prettier also sorts the imports, with the plugin that
 * .prettierrc names, so another order of them, which is the order in which the
 * modules load, is not seen either.
 */
async function formatted(
  files: Files,
): Promise<ReadonlyMap<string, ComparedFile>> {
  const unformatted = (written: string) => ({ written, formatted: written });
  const prettierrc = files.get('.prettierrc');
  if (prettierrc === undefined) {
    return new Map(
      Array.from(files, ([file, text]) => [file, unformatted(text)]),
    );
  }
  const { plugins, ...options } = parseJson<
    Omit<Options, 'plugins'> & { plugins?: string[] }
  >(prettierrc);
  const installed = plugins && {
    plugins: plugins.filter(
      (plugin) => plugin !== 'prettier-plugin-tailwindcss',
    ),
  };
  return new Map(
    await Promise.all(
      Array.from(files, async ([file, text]) => {
        if (holdsJson(file)) return [file, unformatted(text)] as const;
        // No such folder exists, and resolveConfig is off, so Prettier reads
        // neither a file nor a .prettierrc of this repo.
        const filepath = join('/virtual', file);
        const { inferredParser } = await getFileInfo(filepath, {
          resolveConfig: false,
        });
        if (inferredParser === null) return [file, unformatted(text)] as const;
        try {
          const layout = { ...options, ...installed, filepath };
          return [
            file,
            { written: text, formatted: await format(text, layout) },
          ] as const;
        } catch (cause) {
          throw new Error(`Prettier cannot read ${file}.`, { cause });
        }
      }),
    ),
  );
}

/**
 * What says that a file was written with a newline at its end: a tool that
 * appends a line to a file without it joins the two. Prettier adds the newline
 * to each file that it formats, so only the text before it can tell.
 */
const withFinalNewline = (facts: Facts, { written }: ComparedFile): Facts =>
  written.endsWith('\n')
    ? new Map([...facts, ...plainFacts([['final newline', 'a newline']])])
    : facts;

/**
 * The facts of the lines. Only Markdown keeps its blank lines, which end a
 * paragraph there. In no other file of the baselines does one have a meaning: a
 * string of several lines or a heredoc would give it one.
 */
function compareLines(
  file: string,
  migratedText: string,
  freshText: string,
): [Facts, Facts] {
  const name = basename(file);
  if (/^\.(?:\w+ignore|env(?:\..+)?)$/.test(name)) {
    return [lineSetFacts(migratedText), lineSetFacts(freshText)];
  }
  if (name === composePath)
    return [composeFacts(migratedText), composeFacts(freshText)];
  const lines = (text: string) => {
    const all = numberedLines(name === 'LICENSE' ? withoutYear(text) : text);
    return file.endsWith('.md') ? all : all.filter((line) => line.text !== '');
  };
  return lineFacts(lines(migratedText), lines(freshText));
}

function compareFile(
  file: string,
  migratedFile: ComparedFile,
  freshFile: ComparedFile,
): [Facts, Facts] {
  if (holdsJson(file)) {
    return [
      jsonFacts(file, migratedFile.written),
      jsonFacts(file, freshFile.written),
    ];
  }
  const [migratedFacts, freshFacts] = compareLines(
    file,
    migratedFile.formatted,
    freshFile.formatted,
  );
  return [
    withFinalNewline(migratedFacts, migratedFile),
    withFinalNewline(freshFacts, freshFile),
  ];
}

/**
 * Where a migrated workspace is not what the generators write now. JSON is
 * compared by its values, and a list keeps its order; compose.yml by its values
 * and its comments; an ignore or env file by its lines in no order; any other file by its lines, after Prettier. The final
 * newline of a file that is not JSON is compared as it was written. Left out are
 * the commands of the targets, the versions in a package.json, the secret that
 * auth generates, the copyright year of a LICENSE and, outside Markdown, the
 * blank lines.
 */
export async function differences(
  migratedTree: Files,
  freshTree: Files,
): Promise<FoundDifference[]> {
  const [migratedFiles, freshFiles] = await Promise.all([
    formatted(migratedTree),
    formatted(freshTree),
  ]);
  const found: FoundDifference[] = [];
  for (const file of new Set([...migratedFiles.keys(), ...freshFiles.keys()])) {
    const before = migratedFiles.get(file);
    const after = freshFiles.get(file);
    if (before === undefined || after === undefined) {
      const onlyIn = before === undefined ? 'fresh' : 'migrated';
      found.push({ kind: 'file', file, onlyIn });
      continue;
    }
    const [migratedFacts, freshFacts] = compareFile(file, before, after);
    for (const place of new Set([
      ...migratedFacts.keys(),
      ...freshFacts.keys(),
    ])) {
      const migratedFact = migratedFacts.get(place);
      const freshFact = freshFacts.get(place);
      if (migratedFact?.value === freshFact?.value) continue;
      found.push({
        kind: 'place',
        file,
        place,
        migrated: migratedFact?.value,
        fresh: freshFact?.value,
        printed: { migrated: migratedFact?.printed, fresh: freshFact?.printed },
      });
    }
  }
  return found;
}

/** A difference as text: where it is and what each side has. */
function stated(difference: Difference): {
  where: string;
  migrated: string;
  fresh: string;
} {
  if (difference.kind === 'place') {
    return {
      where: `${difference.file} ${difference.place}`,
      migrated: difference.migrated ?? '(none)',
      fresh: difference.fresh ?? '(none)',
    };
  }
  const where = `${difference.file} whole file`;
  return difference.onlyIn === 'migrated'
    ? { where, migrated: 'a file', fresh: '(none)' }
    : { where, migrated: '(none)', fresh: 'a file' };
}

/**
 * Fails with each difference that has no row in `accepted`, each row whose
 * place now has other values, and each row whose place is no difference any
 * more.
 */
export function assertOnlyAccepted(
  release: string,
  found: readonly FoundDifference[],
  accepted: readonly AcceptedDifference[],
): void {
  const differing = new Map(
    found.map((difference) => {
      const { where, migrated: before, fresh: after } = stated(difference);
      const print =
        difference.kind === 'place'
          ? stated({ ...difference, ...difference.printed })
          : stated(difference);
      const failure = `${where}\n  migrated from ${release}: ${print.migrated}\n  fresh: ${print.fresh}`;
      return [where, { before, after, failure }];
    }),
  );
  const acceptedPlaces = new Set(accepted.map((row) => stated(row).where));
  const unaccepted = [...differing]
    .filter(([where]) => !acceptedPlaces.has(where))
    .map(([, { failure }]) => failure);
  const staleRows = accepted.flatMap((row) => {
    const { where, migrated: before, fresh: after } = stated(row);
    const now = differing.get(where);
    if (now === undefined) {
      return [`${where}\n  accepted, but it is no difference: ${row.why}`];
    }
    if (now.before === before && now.after === after) return [];
    return [
      `${now.failure}\n  the accepted row is out of date, it states migrated: ${before}, fresh: ${after} (${row.why})`,
    ];
  });
  const failures = [...unaccepted, ...staleRows];
  if (failures.length > 0) assert.fail(failures.join('\n'));
}
