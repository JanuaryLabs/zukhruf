import { basename } from 'node:path';

import { ChangeType, type StringChange } from '@nx/devkit';
import * as ts from 'typescript';

import { identifierNames } from './free-name.ts';
import {
  type UnfollowedUse,
  exportedName,
  readDeclaration,
  unfollowedUses,
} from './module-uses.ts';
import { loadedModule, moduleName } from './syntax.ts';

/** A part of the text of the file as the caller gives it, from `start` up to `end`. */
export interface Place {
  readonly start: number;
  readonly end: number;
}

/** A place that names the export, with the text that names it by its new name. */
export class Edit implements Place {
  readonly start: number;
  readonly end: number;
  readonly text: string;

  constructor({ start, end }: Place, text: string) {
    this.start = start;
    this.end = end;
    this.text = text;
  }

  /** For applyChangesToString of @nx/devkit. */
  get changes(): StringChange[] {
    const { start, end, text } = this;
    return [
      { type: ChangeType.Delete, start, length: end - start },
      { type: ChangeType.Insert, index: start, text },
    ];
  }
}

interface Rename<Form extends string> {
  readonly form: Form;
  readonly oldName: string;
  readonly newName: string;
}

interface SpecifierRename<Form extends string> extends Rename<Form> {
  /** The whole specifier: `type Old as X`. */
  readonly specifier: Edit;
}

interface ImportRename extends SpecifierRename<'import'> {
  /** Each use of the binding in the file. */
  readonly uses: readonly Edit[];
}

interface AliasedImportRename extends SpecifierRename<'aliased-import'> {
  readonly alias: string;
}

interface ReExportRename extends SpecifierRename<'re-export'> {
  /** The name that the file exports, before and after the rename. */
  readonly exported: string;
}

interface MemberRename<Form extends string> extends Rename<Form> {
  /** Each name of the export, in the order of the file. */
  readonly uses: readonly [Edit, ...Edit[]];
}

/** An export that the file now names by its new name. */
export type Renamed =
  /** `import { New }`: each use has the new name too. */
  | ImportRename
  /** `import { New as X }`: the uses keep the name X. */
  | AliasedImportRename
  /** `import { New as Old }`, where the new name would clash with a name of the file, make a JSX tag an HTML element, or leave a `@jsx` comment behind: the uses keep the old one. */
  | SpecifierRename<'kept-import'>
  /** `export { New as Old } from '…'`: the file exports the name it exported before. */
  | ReExportRename
  /** `ns.New`, `import('…').New`, `require('…').New` or `const { New: Old } = ns`. */
  | MemberRename<'namespace-read'>
  /** `declare module '…' { interface New {} }`. */
  | MemberRename<'augmentation'>;

type UnfollowedKind =
  /** `export * from '…'` or `export * as name from '…'`, which no longer exports the old names. */
  | 'star-export'
  /** `require('…')` in a TypeScript file, where its value has no type, or whose value goes elsewhere: `module.exports = require('…')`. */
  | 'require'
  /** `(ns as any).Old`, or the cast alone when its value goes elsewhere: `const all = ns as any`. */
  | 'cast'
  /** `ns[key]`, `(typeof ns)[Key]` or `const { [key]: value } = ns`. */
  | 'computed-read'
  /** The whole module where the types do not follow it, or where the file exports it: `spyOn(ns, 'Old')`, `return ns`, `Pick<typeof ns, 'Old'>`, `export { ns }`. */
  | 'passed-on'
  /** The name of the module as a text, such as a mock takes it. */
  | 'module-string'
  /** A string or a comment that holds the module and an old name, such as the code that a generator writes, or a JSDoc `@import` in a TypeScript file. */
  | 'code-text'
  /**
   * `declare module '…' { interface Old {} }` in a file that has the new name
   * already, or that declares the module itself. Or an import or a re-export
   * of an old name where TypeScript permits none and binds none: in an
   * augmentation of another module, a `declare global`, a namespace or a
   * function.
   */
  | 'module-declaration'
  /** `/// <reference types="…" />`, whose place is the name in it. */
  | 'types-reference';

/** A place that reads an old name, or that can read one, and that stays as it is. */
export interface Unfollowed extends Place {
  readonly kind: UnfollowedKind;
}

/** The rename in one file. Both lists are in the order of the file. */
export class FileRename {
  readonly renamed: readonly Renamed[];
  readonly unfollowed: readonly Unfollowed[];

  constructor(renamed: readonly Renamed[], unfollowed: readonly Unfollowed[]) {
    this.renamed = renamed.toSorted((a, b) => firstStart(a) - firstStart(b));
    this.unfollowed = unfollowed.toSorted((a, b) => a.start - b.start);
  }

  /** The changes of `facts`, which are all of `renamed` or the ones that the caller takes. */
  changes(facts: readonly Renamed[] = this.renamed): StringChange[] {
    return facts.flatMap(edits).flatMap(({ changes }) => changes);
  }
}

function edits(fact: Renamed): Edit[] {
  return [
    ...('specifier' in fact ? [fact.specifier] : []),
    ...('uses' in fact ? fact.uses : []),
  ];
}

function firstStart(fact: Renamed): number {
  return 'specifier' in fact ? fact.specifier.start : fact.uses[0].start;
}

/**
 * New names for exports of one module, in the files that read them.
 *
 * TypeScript's own rename finds each place by symbol and scope. It starts at
 * a declaration of the old name in memory, so the module needs no installed
 * copy. A re-export becomes `New as Old`, so the exports of the file do not
 * change. An import in a file that has the new name already becomes
 * `New as Old` too, so no two bindings clash and its uses stay.
 *
 * A new name can also be an old name of the same map (a swap, or a chain from
 * A to B and from B to C). Such a map runs once: the text does not say which
 * B is new, so a second run renames it again.
 */
export class ExportRename {
  readonly #module: string;
  readonly #names: ReadonlyMap<string, string>;

  constructor({
    module,
    names,
  }: {
    readonly module: string;
    /** Each old name to its new one, which no two old names share. */
    readonly names: ReadonlyMap<string, string>;
  }) {
    for (const [newName, olds] of Map.groupBy(names, ([, to]) => to))
      if (olds.length > 1)
        throw new Error(
          `${olds.map(([oldName]) => oldName).join(' and ')} of '${module}' cannot both become ${newName}: an import of both would bind one name twice.`,
        );
    this.#module = module;
    this.#names = names;
  }

  /**
   * The rename in one TypeScript or JavaScript file. In a file whose text
   * holds no old name, what is unfollowed is each place where the file exports
   * the whole module, and each reference to its types.
   */
  in(source: ts.SourceFile): FileRename {
    const { fileName, text } = source;
    if (!text.includes(this.#module)) return new FileRename([], []);
    const names = new Map(
      this.#names.entries().filter(([oldName]) => text.includes(oldName)),
    );
    const baseName = basename(fileName);
    if (names.size === 0) {
      const file = new PlainFile(baseName, text, this.#module);
      return new FileRename([], new WholeModule(file, new Set()).unfollowed());
    }
    using file = new TypedFile(baseName, text, this.#module, [...names.keys()]);
    const renames = new Renames(file, identifierNames(source));
    for (const [oldName, newName] of names) renames.add(oldName, newName);
    return new FileRename(renames.renamed, [
      ...renames.unfollowed,
      ...new WholeModule(file, renames.reads).unfollowed(),
      ...new OtherReads(file, renames.renamed.flatMap(edits)).unfollowed(),
    ]);
  }
}

/** One parse of a host file. */
abstract class HostFile {
  readonly module: string;
  /** The old names that the text holds. */
  readonly names: readonly string[];
  readonly source: ts.SourceFile;
  /** Every node of the file, without those of its JSDoc. */
  readonly nodes: readonly ts.Node[];
  /** Where the text of the file ends. */
  readonly end: number;

  constructor(
    module: string,
    names: readonly string[],
    source: ts.SourceFile,
    end: number,
  ) {
    this.module = module;
    this.names = names;
    this.source = source;
    this.end = end;
    this.nodes = withDescendants(source).filter(
      (node) => this.holds(node) || node.getStart() < end,
    );
  }

  /** Whether `node` ends in the text of the file: an open template or bracket goes on after it. */
  holds(node: ts.Node): boolean {
    return node.getEnd() <= this.end;
  }

  place(node: ts.Node): Place {
    return {
      start: node.getStart(),
      end: Math.min(node.getEnd(), this.end),
    };
  }

  unfollowed(kind: UnfollowedKind, node: ts.Node): Unfollowed {
    return { kind, ...this.place(node) };
  }

  /** Whether `node` is the whole module: a namespace of it, its type, or a promise of it. */
  abstract isWholeModule(node: ts.Node): boolean;

  /** Whether an old name can get lost where the whole module at `node` leaves the sight of the tool. */
  abstract canLoseName(node: ts.Node): boolean;
}

/**
 * A file with an old name and a declaration of the old names of the module,
 * as TypeScript reads both.
 *
 * TypeScript searches a file only when it imports the module in some forms
 * and has the name as an identifier or a quoted key, so it would leave out
 * `let rows: typeof import('…')` and `(typeof rows)['Old']`. The statement
 * `import('…').Old` after the text makes it search every file.
 */
class TypedFile extends HostFile implements Disposable {
  readonly #service: ts.LanguageService;
  readonly #checker: ts.TypeChecker;
  readonly #declaration: ts.SourceFile;
  /** Whether any expression can be the whole module, so that a file with named imports alone asks TypeScript for no type. */
  readonly #hasWholeModule: boolean;

  constructor(
    name: string,
    text: string,
    module: string,
    names: readonly string[],
  ) {
    const host = `/host/${name}`;
    const declaration = '/module/index.d.ts';
    const texts = new Map([
      [host, `${text}\n${[`import('${module}')`, ...names].join('.')};`],
      [declaration, declareExports(names)],
    ]);
    const service = ts.createLanguageService({
      getCompilationSettings: () => ({
        allowJs: true,
        jsx: ts.JsxEmit.Preserve,
        module: ts.ModuleKind.Preserve,
        noLib: true,
        strict: true,
        target: ts.ScriptTarget.ESNext,
        types: [],
      }),
      getCurrentDirectory: () => '/',
      getDefaultLibFileName: ts.getDefaultLibFileName,
      getScriptFileNames: () => [...texts.keys()],
      getScriptVersion: () => '1',
      getScriptSnapshot: (path) => {
        const known = texts.get(path);
        return known === undefined
          ? undefined
          : ts.ScriptSnapshot.fromString(known);
      },
      fileExists: (path) => texts.has(path),
      readFile: (path) => texts.get(path),
      resolveModuleNameLiterals: (literals) =>
        literals.map((literal) => ({
          resolvedModule:
            literal.text === module
              ? { resolvedFileName: declaration, extension: ts.Extension.Dts }
              : undefined,
        })),
    });
    const program = service.getProgram();
    const source = program?.getSourceFile(host);
    const declared = program?.getSourceFile(declaration);
    if (program === undefined || source === undefined || declared === undefined)
      throw new Error(`TypeScript does not read ${name}.`);
    super(module, names, source, text.length);
    this.#service = service;
    this.#checker = program.getTypeChecker();
    this.#declaration = declared;
    // The nodes leave out JSDoc, where a JavaScript file can name the module.
    this.#hasWholeModule =
      (source.flags & ts.NodeFlags.JavaScriptFile) !== 0 ||
      this.nodes.some((node) => givesWholeModule(node, module));
  }

  [Symbol.dispose](): void {
    this.#service.dispose();
  }

  /** Each node that names the export `oldName`, and each use of a binding of that name. */
  findNames(oldName: string): ts.Node[] {
    return this.#locations(
      this.#declaration.fileName,
      this.#declaration.text.indexOf(` ${oldName} {`) + 1,
      false,
    )
      .map(({ textSpan }) => this.nodeAt(textSpan.start))
      .toSorted((a, b) => a.getStart() - b.getStart());
  }

  /** Each use of the binding that `name` declares, with the text that keeps a key or an exported name. */
  findUses(name: ts.Identifier): ts.RenameLocation[] {
    const start = name.getStart();
    return this.#locations(this.source.fileName, start, true).filter(
      ({ textSpan }) => textSpan.start !== start,
    );
  }

  /** The names that the `@jsx` and `@jsxFrag` comments of the file read. */
  jsxFactories(): ReadonlySet<string> {
    const { text } = this.source;
    const comments = ts.getLeadingCommentRanges(text, 0) ?? [];
    return new Set(
      comments
        .flatMap(({ pos, end }) => [
          ...text
            .slice(pos, end)
            .matchAll(/@jsx(?:Frag)?\s+([\p{ID_Continue}$]+)/gu),
        ])
        .flatMap(([, name]) => name ?? []),
    );
  }

  /** Whether TypeScript finds a declaration of the name at `position`, in a JSDoc comment too. */
  binds(position: number): boolean {
    const node = this.nodeAt(position);
    return (
      ts.isIdentifier(node) &&
      node.getStart() === position &&
      this.#checker.getSymbolAtLocation(node)?.declarations !== undefined
    );
  }

  /** The comment that holds `position`. Line comments under each other are one. */
  commentAt(position: number): Place | undefined {
    const { fileName, text } = this.source;
    const span = this.#service.getSpanOfEnclosingComment(
      fileName,
      position,
      false,
    );
    if (span === undefined) return undefined;
    const { start, length } = span;
    const lines = [
      ...text.matchAll(/(?<=^[ \t]*)\/\/.*(?:\r?\n[ \t]*\/\/.*)*/gm),
    ]
      .map(({ index, 0: block }) => ({
        start: index,
        end: index + block.length,
      }))
      .find((block) => contains(block, start));
    return {
      start: lines?.start ?? start,
      end: Math.min(lines?.end ?? start + length, this.end),
    };
  }

  /** By its members, so what is left of the module after `const { open, ...rest } = ns`, and `{ ...ns }`, are the module too. */
  isWholeModule(node: ts.Node): boolean {
    if (!this.#hasWholeModule) return false;
    const type = this.#checker.getTypeAtLocation(node);
    const value = this.#checker.getAwaitedType(type) ?? type;
    return (value.isUnion() ? value.types : [value]).some((each) =>
      this.names.some((name) =>
        each
          .getProperty(name)
          ?.declarations?.some(
            (declaration) => declaration.getSourceFile() === this.#declaration,
          ),
      ),
    );
  }

  canLoseName(): boolean {
    return true;
  }

  /** The innermost node at a position, in a JSDoc comment too. */
  nodeAt(position: number): ts.Node {
    let node: ts.Node = this.source;
    for (;;) {
      const child = node
        .getChildren()
        .find(
          (each) =>
            each.getStart(this.source, true) <= position &&
            position < each.getEnd(),
        );
      if (child === undefined) return node;
      node = child;
    }
  }

  #locations(
    path: string,
    position: number,
    keepsNames: boolean,
  ): ts.RenameLocation[] {
    const found = this.#service.findRenameLocations(
      path,
      position,
      false,
      false,
      { providePrefixAndSuffixTextForRename: keepsNames },
    );
    // TypeScript gives the name in an import type and a quoted name twice.
    const byStart = new Map(
      found
        ?.filter(
          ({ fileName, textSpan }) =>
            fileName === this.source.fileName && textSpan.start < this.end,
        )
        .map((location) => [location.textSpan.start, location]),
    );
    return [...byStart.values()];
  }
}

/**
 * A file with no old name, read by its syntax alone: a binding of the module
 * counts wherever the file has its name, unless a parameter shadows it.
 */
class PlainFile extends HostFile {
  readonly #bindings = new Set<string>();
  /** The names in `export { … }` and `export default name`. */
  readonly #exported = new Set<string>();

  constructor(name: string, text: string, module: string) {
    super(
      module,
      [],
      ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true),
      text.length,
    );
    for (const node of this.nodes) {
      const binding = this.#boundTo(node);
      if (binding !== undefined) this.#bindings.add(binding.text);
      let exported: ts.Node | undefined;
      if (ts.isExportSpecifier(node)) exported = originalName(node);
      else if (ts.isExportAssignment(node)) exported = node.expression;
      if (exported !== undefined && ts.isIdentifier(exported))
        this.#exported.add(exported.text);
    }
  }

  isWholeModule(node: ts.Node): boolean {
    if (ts.isIdentifier(node))
      return this.#bindings.has(node.text) && !isParameter(node);
    if (ts.isAwaitExpression(node) || isWrapper(node))
      return this.isWholeModule(node.expression);
    if (ts.isObjectLiteralExpression(node))
      return node.properties.some(
        (each) =>
          ts.isSpreadAssignment(each) && this.isWholeModule(each.expression),
      );
    return (
      ts.isCallExpression(node) &&
      (loadedModule(node) === this.module || requires(node, this.module))
    );
  }

  /** Whether the file exports the value at `node`: as it is, in an object or an array, or as the result of a function. */
  canLoseName(node: ts.Node): boolean {
    let value = node;
    for (;;) {
      const { parent } = value;
      if (ts.isExportAssignment(parent) || ts.isExportSpecifier(parent))
        return true;
      if (ts.isVariableDeclaration(parent)) return this.#exports(parent);
      if (isAssignment(parent)) return isCommonJsExports(parent.left);
      if (ts.isReturnStatement(parent)) {
        const container = ts.findAncestor(parent, ts.isFunctionLike);
        if (container === undefined) return false;
        if (ts.isFunctionDeclaration(container))
          return this.#exports(container);
        value = container;
      } else if (handsOn(parent)) value = parent;
      else return false;
    }
  }

  #exports(node: ts.VariableDeclaration | ts.FunctionDeclaration): boolean {
    return (
      isExported(node) ||
      (node.name !== undefined &&
        ts.isIdentifier(node.name) &&
        this.#exported.has(node.name.text))
    );
  }

  /** The name that `node` gives to the whole module. */
  #boundTo(node: ts.Node): ts.Identifier | undefined {
    if (ts.isNamespaceImport(node)) {
      const declaration = node.parent.parent;
      return ts.isImportDeclaration(declaration) &&
        moduleName(declaration) === this.module
        ? node.name
        : undefined;
    }
    if (ts.isImportEqualsDeclaration(node))
      return importsModule(node, this.module) ? node.name : undefined;
    let name: ts.Node | undefined;
    let value: ts.Expression | undefined;
    if (ts.isVariableDeclaration(node)) {
      name = node.name;
      value = node.initializer;
    } else if (isAssignment(node)) {
      name = node.left;
      value = node.right;
    }
    return name !== undefined &&
      ts.isIdentifier(name) &&
      value !== undefined &&
      this.isWholeModule(value)
      ? name
      : undefined;
  }
}

/**
 * The module with each name as a class and a namespace, which together have
 * every meaning a read can ask for: a value, a type, and `Name.Member` as a
 * type. The Promise lets TypeScript follow an `import()`, and `__esModule`
 * gives that import the type of the module itself.
 */
function declareExports(names: readonly string[]): string {
  return [
    'export declare const __esModule: true;',
    ...names.map(
      (name) =>
        `export declare class ${name} {}\nexport declare namespace ${name} {}`,
    ),
    `declare global {
  interface PromiseLike<T> { then<A = T, B = never>(read?: ((value: T) => A | PromiseLike<A>) | null, failed?: ((reason: any) => B | PromiseLike<B>) | null): PromiseLike<A | B>; }
  interface Promise<T> {
    then<A = T, B = never>(read?: ((value: T) => A | PromiseLike<A>) | null, failed?: ((reason: any) => B | PromiseLike<B>) | null): Promise<A | B>;
    catch<B = never>(failed?: ((reason: any) => B | PromiseLike<B>) | null): Promise<T | B>;
    finally(run?: (() => void) | null): Promise<T>;
  }
  interface PromiseConstructor { new <T>(run: (resolve: (value: T) => void) => void): Promise<T>; }
  var Promise: PromiseConstructor;
}`,
  ].join('\n');
}

/** Whether `text` is the name of the module where more than its named exports can come from it. */
function givesWholeModule(node: ts.Node, module: string): boolean {
  const { parent } = node;
  if (!ts.isStringLiteralLike(node) || node.text !== module) return false;
  if (!ts.isImportDeclaration(parent))
    return !(ts.isExportDeclaration(parent) || ts.isModuleDeclaration(parent));
  const bindings = parent.importClause?.namedBindings;
  return bindings !== undefined && ts.isNamespaceImport(bindings);
}

function withDescendants(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return nodes;
}

/** What the new names change in one file. */
class Renames {
  readonly renamed: Renamed[] = [];
  /** The augmentations that keep an old name. */
  readonly unfollowed: Unfollowed[] = [];
  /** Where each read of a member of the module starts that has its new name. */
  readonly reads = new Set<number>();
  readonly #file: TypedFile;
  /** The identifiers of the file, which a new name must not clash with. */
  readonly #taken: ReadonlySet<string>;

  constructor(file: TypedFile, taken: ReadonlySet<string>) {
    this.#file = file;
    this.#taken = taken;
  }

  add(oldName: string, newName: string): void {
    const reads: Edit[] = this.#quotedKeys(oldName).map((key) =>
      this.#replaceName(key, newName),
    );
    const augmentations: ts.Node[] = [];
    for (const node of this.#file.findNames(oldName)) {
      const { parent } = node;
      if (ts.isImportSpecifier(parent)) {
        if (node === originalName(parent))
          this.#addImport(parent, oldName, newName);
      } else if (
        ts.isExportSpecifier(parent) &&
        parent.parent.parent.moduleSpecifier !== undefined
      ) {
        if (node === originalName(parent))
          this.renamed.push({
            form: 're-export',
            oldName,
            newName,
            exported: parent.name.text,
            specifier: this.#renameSpecifier(parent, newName),
          });
      } else if (bindsMember(node))
        reads.push(
          new Edit(this.#file.place(node), `${newName}: ${node.getText()}`),
        );
      else if (readsMember(node)) reads.push(this.#replaceName(node, newName));
      else if (this.#augmentation(node) !== undefined) augmentations.push(node);
    }
    const [first, ...others] = reads.toSorted((a, b) => a.start - b.start);
    if (first !== undefined)
      this.renamed.push({
        form: 'namespace-read',
        oldName,
        newName,
        uses: [first, ...others],
      });
    for (const { start } of reads) this.reads.add(start);
    this.#addAugmentations(augmentations, oldName, newName);
  }

  #addImport(
    specifier: ts.ImportSpecifier,
    oldName: string,
    newName: string,
  ): void {
    const rename = { oldName, newName };
    if (specifier.propertyName !== undefined) {
      this.renamed.push({
        form: 'aliased-import',
        ...rename,
        alias: specifier.name.text,
        specifier: this.#renameSpecifier(specifier, newName),
      });
      return;
    }
    const uses = this.#file.findUses(specifier.name);
    if (
      this.#taken.has(newName) ||
      this.#file.jsxFactories().has(oldName) ||
      (isHtmlTag(newName) &&
        uses.some(({ textSpan }) =>
          isJsxTag(this.#file.nodeAt(textSpan.start)),
        ))
    )
      this.renamed.push({
        form: 'kept-import',
        ...rename,
        specifier: this.#renameSpecifier(specifier, newName),
      });
    else
      this.renamed.push({
        form: 'import',
        ...rename,
        specifier: this.#replaceWithin(specifier, specifier.name, newName),
        uses: uses
          .map(
            ({
              textSpan: { start, length },
              prefixText = '',
              suffixText = '',
            }) =>
              new Edit(
                { start, end: start + length },
                `${prefixText}${newName}${suffixText}`,
              ),
          )
          .toSorted((a, b) => a.start - b.start),
      });
  }

  /** Changes the name the module gives, and leaves the name after `as`. */
  #renameSpecifier(
    specifier: ts.ImportOrExportSpecifier,
    newName: string,
  ): Edit {
    const { name, propertyName } = specifier;
    if (propertyName === undefined)
      return this.#replaceWithin(
        specifier,
        name,
        `${newName} as ${name.getText()}`,
      );
    if (name.text !== newName)
      return this.#replaceWithin(
        specifier,
        propertyName,
        renameText(propertyName, newName),
      );
    const { text } = this.#file.source;
    return new Edit(
      this.#file.place(specifier),
      `${text.slice(specifier.getStart(), propertyName.getStart())}${name.getText()}`,
    );
  }

  #addAugmentations(
    names: readonly ts.Node[],
    oldName: string,
    newName: string,
  ): void {
    if (this.#taken.has(newName)) {
      const blocks = new Set(
        names.flatMap((name) => this.#augmentation(name) ?? []),
      );
      for (const block of blocks)
        this.unfollowed.push(
          this.#file.unfollowed('module-declaration', block),
        );
      return;
    }
    const [first, ...others] = names.map((name) =>
      this.#replaceName(name, newName),
    );
    if (first !== undefined)
      this.renamed.push({
        form: 'augmentation',
        oldName,
        newName,
        uses: [first, ...others],
      });
  }

  #augmentation(node: ts.Node): ts.ModuleDeclaration | undefined {
    return ts.findAncestor(node, (each) => declares(each, this.#file.module));
  }

  /** Each key `'Old'` by which a pattern reads the module. TypeScript's rename leaves it out. */
  #quotedKeys(oldName: string): ts.Node[] {
    return this.#file.nodes.flatMap((node) => {
      const read = patternRead(node);
      return read !== undefined &&
        ts.isStringLiteral(read.key) &&
        read.key.text === oldName &&
        this.#file.isWholeModule(read.of)
        ? [read.key]
        : [];
    });
  }

  #replaceName(node: ts.Node, newName: string): Edit {
    return new Edit(this.#file.place(node), renameText(node, newName));
  }

  /** `node` with `text` where `part` of it stands. */
  #replaceWithin(node: ts.Node, part: ts.Node, text: string): Edit {
    const { text: whole } = this.#file.source;
    return new Edit(
      this.#file.place(node),
      `${whole.slice(node.getStart(), part.getStart())}${text}${whole.slice(part.getEnd(), node.getEnd())}`,
    );
  }
}

/** The places where the whole module leaves the sight of the tool. */
class WholeModule {
  readonly #file: HostFile;
  /** Where each read of a member starts that the tool renames. */
  readonly #reads: ReadonlySet<number>;
  readonly #exportedVariables: ReadonlySet<string>;

  constructor(file: HostFile, reads: ReadonlySet<number>) {
    this.#file = file;
    this.#reads = reads;
    this.#exportedVariables = new Set(
      file.nodes.flatMap((node) =>
        (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) &&
        ts.isIdentifier(node.name) &&
        isExported(node)
          ? [node.name.text]
          : [],
      ),
    );
  }

  unfollowed(): Unfollowed[] {
    const { module, nodes, source } = this.#file;
    return [
      ...source.typeReferenceDirectives
        .filter(({ fileName }) => fileName === module)
        .map(({ pos, end }) => ({
          kind: 'types-reference' as const,
          start: pos,
          end,
        })),
      ...nodes.flatMap((node) => this.#at(node) ?? []),
    ];
  }

  #at(node: ts.Node): Unfollowed | undefined {
    const { module } = this.#file;
    if (ts.isExportDeclaration(node))
      return (node.exportClause === undefined ||
        ts.isNamespaceExport(node.exportClause)) &&
        loadedModule(node) === module
        ? this.#file.unfollowed('star-export', node)
        : undefined;
    if (ts.isImportEqualsDeclaration(node))
      return importsModule(node, module) && isExported(node)
        ? this.#file.unfollowed('passed-on', node)
        : undefined;
    const place = this.#leaving(node);
    return place !== undefined && this.#file.canLoseName(node)
      ? place
      : undefined;
  }

  #leaving(node: ts.Node): Unfollowed | undefined {
    if (!isRead(node)) return undefined;
    const whole = this.#file.isWholeModule(node);
    if (requires(node, this.#file.module))
      return (
        whole ? this.#follows(node) : ts.isExpressionStatement(node.parent)
      )
        ? undefined
        : this.#file.unfollowed('require', node);
    return whole && !this.#follows(node)
      ? this.#file.unfollowed('passed-on', node)
      : undefined;
  }

  /** Whether the tool finds each read of the whole module at `value`, or meets it again in the expression or the type around it. */
  #follows(value: ts.Node): boolean {
    const { parent } = value;
    if (ts.isTypeNode(value))
      return (
        givesType(parent, value) ||
        (ts.isTypeNode(parent) && this.#file.isWholeModule(parent))
      );
    if (isWrapper(parent) || isLookedAt(value)) return true;
    if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'then')
      return this.#followsThen(parent);
    const key = memberKey(value);
    if (key !== undefined) return this.#followsMember(key);
    if (ts.isCallExpression(parent)) return parent.expression === value;
    if (
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent)
    )
      return this.#receives(parent.name);
    if (isAssignment(parent)) return this.#receives(parent.left);
    if (ts.isImportEqualsDeclaration(parent)) return !isExported(parent);
    if (ts.isSpreadAssignment(parent))
      return this.#file.isWholeModule(parent.parent);
    return (
      (ts.isAwaitExpression(parent) ||
        ts.isConditionalExpression(parent) ||
        ts.isBinaryExpression(parent)) &&
      this.#file.isWholeModule(parent)
    );
  }

  /** Whether the read of a member by `key` has its new name, or reads no old one. */
  #followsMember(key: ts.Node): boolean {
    return (
      !isPlainName(key) ||
      !this.#file.names.includes(key.text) ||
      this.#reads.has(key.getStart())
    );
  }

  /** Whether `import('…').then` gives the module to a function in place that keeps its type. */
  #followsThen({ parent }: ts.PropertyAccessExpression): boolean {
    const read = ts.isCallExpression(parent) ? parent.arguments[0] : undefined;
    if (
      read === undefined ||
      !(ts.isArrowFunction(read) || ts.isFunctionExpression(read))
    )
      return false;
    const [value] = read.parameters;
    return value === undefined || this.#receives(value.name);
  }

  /** Whether each read of a variable is the whole module: `let m; m = await import('…')` has no type of its own. */
  #readsWhole(variable: string): boolean {
    return this.#file.nodes
      .filter(
        (node) =>
          ts.isIdentifier(node) && node.text === variable && isRead(node),
      )
      .every((node) => this.#file.isWholeModule(node));
  }

  /** Whether the tool finds each read of the whole module in `target`. */
  #receives(target: ts.BindingName | ts.Expression): boolean {
    if (ts.isIdentifier(target))
      return (
        !this.#exportedVariables.has(target.text) &&
        (this.#file.isWholeModule(target) || this.#readsWhole(target.text))
      );
    if (ts.isObjectBindingPattern(target))
      return !target.elements.some(
        ({ dotDotDotToken, name }) =>
          dotDotDotToken !== undefined &&
          ts.isIdentifier(name) &&
          this.#exportedVariables.has(name.text),
      );
    return ts.isObjectLiteralExpression(target);
  }
}

/** The places, other than those of the whole module, that keep an old name or can read one. */
class OtherReads {
  readonly #file: TypedFile;
  /** Each place that the rename changes. */
  readonly #edited: readonly Place[];

  constructor(file: TypedFile, edited: readonly Place[]) {
    this.#file = file;
    this.#edited = edited;
  }

  unfollowed(): Unfollowed[] {
    const { module, source } = this.#file;
    const uses = unfollowedUses(source, new Set([module]));
    return [
      ...this.#file.nodes.flatMap((node) => this.#at(node) ?? []),
      ...this.#codeTexts(uses),
      ...this.#comments(uses),
    ];
  }

  #at(node: ts.Node): Unfollowed | undefined {
    const { module, source } = this.#file;
    if (ts.isStringLiteralLike(node))
      return node.text === module &&
        !isModuleSpecifier(node) &&
        !requires(node.parent, module)
        ? this.#file.unfollowed('module-string', node)
        : undefined;
    if (declares(node, module))
      return ts.isExternalModule(source)
        ? undefined
        : this.#file.unfollowed('module-declaration', node);
    if (this.#isPassedOver(node))
      return this.#file.unfollowed('module-declaration', node);
    const computed = computedRead(node);
    if (computed !== undefined && this.#file.isWholeModule(computed.of))
      return this.#file.unfollowed('computed-read', computed.read);
    if (
      !isWrapper(node) ||
      !this.#file.isWholeModule(node.expression) ||
      this.#file.isWholeModule(node)
    )
      return undefined;
    const read = this.#readThrough(node);
    return read && this.#file.unfollowed('cast', read);
  }

  /** The read of an old name through `cast`, or `cast` when it is no read of one name; undefined for a read of another name. */
  #readThrough(cast: ts.Expression): ts.Node | undefined {
    let value = cast;
    while (isWrapper(value.parent)) value = value.parent;
    const key = memberKey(value);
    if (key === undefined || !isPlainName(key)) return cast;
    return this.#file.names.includes(key.text) ? value.parent : undefined;
  }

  #codeTexts(uses: readonly UnfollowedUse[]): Unfollowed[] {
    const texts = new Map(
      uses.flatMap((use) =>
        use.kind === 'string' ? [readText(use.node)] : [],
      ),
    );
    return [...texts].flatMap(([node, text]) =>
      this.#file.holds(node) && this.#oldNames(text).length > 0
        ? [this.#file.unfollowed('code-text', node)]
        : [],
    );
  }

  /** Each comment that names the module, or a JSDoc `@import` of it, and an old name that has no edit and no declaration. */
  #comments(uses: readonly UnfollowedUse[]): Unfollowed[] {
    const { module, source } = this.#file;
    const { text } = source;
    const comments = [
      ...[...text.matchAll(new RegExp(RegExp.escape(module), 'g'))]
        .flatMap(({ index }) => this.#file.commentAt(index) ?? [])
        .filter(({ start, end }) =>
          namesModule(text.slice(start, end), module),
        ),
      ...uses.flatMap(({ kind, start }) =>
        kind === 'namespace-read' ? (this.#file.commentAt(start) ?? []) : [],
      ),
    ].filter(({ start, end }) =>
      this.#oldNames(text.slice(start, end)).some(
        (index) =>
          !this.#isEdited(start + index) && !this.#file.binds(start + index),
      ),
    );
    return [
      ...new Map(comments.map((place) => [place.start, place])).values(),
    ].map((place) => ({ kind: 'code-text', ...place }));
  }

  /** Where each old name starts in `text`, other than in the name of the module. */
  #oldNames(text: string): number[] {
    const { module, names } = this.#file;
    return [
      ...text
        .replaceAll(module, ' '.repeat(module.length))
        .matchAll(/[\p{ID_Continue}$]+/gu),
    ].flatMap(({ index, 0: word }) => (names.includes(word) ? [index] : []));
  }

  #isEdited(position: number): boolean {
    return this.#edited.some((place) => contains(place, position));
  }

  /** Whether `node` is an import or a re-export of an old name, or of the whole module, that TypeScript does not bind. */
  #isPassedOver(node: ts.Node): boolean {
    const { module, names } = this.#file;
    if (ts.isImportEqualsDeclaration(node))
      return (
        importsModule(node, module) &&
        !isExported(node) &&
        !this.#file.isWholeModule(node.name)
      );
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node))
      return false;
    const declaration = readDeclaration(node);
    return (
      declaration?.module.text === module &&
      [...declaration.elements].some(
        (element) =>
          names.includes(exportedName(element)) &&
          !this.#isEdited(element.getStart()),
      )
    );
  }
}

function contains({ start, end }: Place, position: number): boolean {
  return start <= position && position < end;
}

/** Whether a comment names `module`, by the rule that unfollowedUses has for a string. */
function namesModule(comment: string, module: string): boolean {
  const literal = ts.createSourceFile(
    'comment.ts',
    JSON.stringify(comment),
    ts.ScriptTarget.Latest,
    true,
  );
  return unfollowedUses(literal, new Set([module])).length > 0;
}

/** The literal that `part` is in, which can be a template, and its text without the values in it. */
function readText(
  part: ts.StringLiteral | ts.TemplateLiteralToken | ts.JsxText,
): readonly [ts.Node, string] {
  const parent = ts.isTemplateHead(part) ? part.parent : part.parent.parent;
  if (
    !(ts.isTemplateHead(part) || ts.isTemplateMiddleOrTemplateTail(part)) ||
    !(ts.isTemplateExpression(parent) || ts.isTemplateLiteralTypeNode(parent))
  )
    return [part, part.text];
  const { head, templateSpans } = parent;
  return [
    parent,
    [head.text, ...templateSpans.map(({ literal }) => literal.text)].join(' '),
  ];
}

/** `node`, a name, by its new name, in its quotes when it has them. */
function renameText(node: ts.Node, newName: string): string {
  const quote = ts.isStringLiteralLike(node) ? node.getText().charAt(0) : '';
  return `${quote}${newName}${quote}`;
}

/** Whether JSX reads `<name>` as an HTML element and not as a binding of the file. */
function isHtmlTag(name: string): boolean {
  return /^[a-z]/.test(name);
}

function isJsxTag(name: ts.Node): boolean {
  const { parent } = name;
  return (
    (ts.isJsxOpeningLikeElement(parent) || ts.isJsxClosingElement(parent)) &&
    parent.tagName === name
  );
}

/** Whether `name` reads the export into a binding of the same name: `const { Old } = ns` or `({ Old } = ns)`. */
function bindsMember(name: ts.Node): boolean {
  const { parent } = name;
  if (ts.isBindingElement(parent))
    return (
      parent.name === name &&
      parent.propertyName === undefined &&
      parent.dotDotDotToken === undefined
    );
  return (
    ts.isShorthandPropertyAssignment(parent) &&
    assignedTo(parent.parent) !== undefined
  );
}

/** Whether `name` names a member of the value or the type before it, and no binding of the file. */
function readsMember(name: ts.Node): boolean {
  const { parent } = name;
  if (ts.isStringLiteralLike(name)) return true;
  if (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent))
    return parent.name === name;
  if (ts.isBindingElement(parent)) return parent.propertyName === name;
  if (ts.isJSDocMemberName(parent)) return parent.right === name;
  if (ts.isQualifiedName(parent))
    return parent.right === name || readsMember(parent);
  return ts.isImportTypeNode(parent) && parent.qualifier === name;
}

/** The key by which the parent of `value` reads a member of it. */
function memberKey(value: ts.Node): ts.Node | undefined {
  const { parent } = value;
  if (ts.isPropertyAccessExpression(parent)) return parent.name;
  return ts.isElementAccessExpression(parent) && parent.expression === value
    ? parent.argumentExpression
    : undefined;
}

/** Whether `key` is a name that the text spells out. */
function isPlainName(
  key: ts.Node,
): key is ts.Identifier | ts.StringLiteralLike {
  return ts.isIdentifier(key) || ts.isStringLiteralLike(key);
}

/** The name that `specifier` takes: `Old` in `Old as X`. */
function originalName({
  name,
  propertyName,
}: ts.ImportOrExportSpecifier): ts.ModuleExportName {
  return propertyName ?? name;
}

/** The value that an assignment gives to `pattern`, its left side. */
function assignedTo(pattern: ts.Node): ts.Expression | undefined {
  const { parent } = pattern;
  return isAssignment(parent) && parent.left === pattern
    ? parent.right
    : undefined;
}

/** The key that a part of a pattern has before its `:`, and what the pattern reads. */
function patternRead(
  node: ts.Node,
): { readonly key: ts.PropertyName; readonly of: ts.Node } | undefined {
  if (ts.isBindingElement(node))
    return node.propertyName && { key: node.propertyName, of: node.parent };
  if (!ts.isPropertyAssignment(node)) return undefined;
  const of = assignedTo(node.parent);
  return of && { key: node.name, of };
}

/** Whether `text` is the module that an import, a re-export, an augmentation or an `import()` names. */
function isModuleSpecifier(text: ts.StringLiteralLike): boolean {
  const { parent } = text;
  return (
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isExternalModuleReference(parent) ||
    ts.isModuleDeclaration(parent) ||
    // TypeScript follows a type import() of a plain string only.
    (ts.isStringLiteral(text) &&
      ts.isLiteralTypeNode(parent) &&
      ts.isImportTypeNode(parent.parent)) ||
    loadedModule(parent) !== undefined
  );
}

/** Whether `node` is `require('…')` of `module`. */
function requires(node: ts.Node, module: string): node is ts.CallExpression {
  if (
    !ts.isCallExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== 'require'
  )
    return false;
  const [path] = node.arguments;
  return (
    path !== undefined && ts.isStringLiteralLike(path) && path.text === module
  );
}

/** Whether `node` is `import … = require('…')` of `module`. */
function importsModule(
  { moduleReference }: ts.ImportEqualsDeclaration,
  module: string,
): boolean {
  return (
    ts.isExternalModuleReference(moduleReference) &&
    ts.isStringLiteral(moduleReference.expression) &&
    moduleReference.expression.text === module
  );
}

/** Whether `node` is `declare module '…'` of `module`. */
function declares(node: ts.Node, module: string): node is ts.ModuleDeclaration {
  return (
    ts.isModuleDeclaration(node) &&
    ts.isStringLiteral(node.name) &&
    node.name.text === module
  );
}

function isExported(node: ts.Declaration): boolean {
  return (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
}

/** Whether `node` is `exports`, `module.exports` or a member of one of them. */
function isCommonJsExports(node: ts.Expression): boolean {
  if (ts.isIdentifier(node)) return node.text === 'exports';
  return (
    ts.isPropertyAccessExpression(node) &&
    (isCommonJsExports(node.expression) ||
      (ts.isIdentifier(node.expression) &&
        node.expression.text === 'module' &&
        node.name.text === 'exports'))
  );
}

function isParameter(name: ts.Identifier): boolean {
  return (
    ts.findAncestor(
      name,
      (node) =>
        ts.isFunctionLike(node) &&
        node.parameters.some(
          (parameter) =>
            ts.isIdentifier(parameter.name) &&
            parameter.name.text === name.text,
        ),
    ) !== undefined
  );
}

function isAssignment(node: ts.Node): node is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken)
  );
}

/** Whether `node` is an expression or a type that the file reads, and not the name of a declaration, of a member or of an attribute. */
function isRead(node: ts.Node): boolean {
  if (ts.isTypeNode(node)) return true;
  if (!ts.isExpression(node) || assignedTo(node) !== undefined) return false;
  if (!ts.isIdentifier(node)) return true;
  const { parent } = node;
  if (ts.isExportSpecifier(parent))
    return (
      parent.parent.parent.moduleSpecifier === undefined &&
      originalName(parent) === node
    );
  if (ts.isShorthandPropertyAssignment(parent))
    return assignedTo(parent.parent) === undefined;
  return !(
    ('name' in parent && parent.name === node) ||
    ('propertyName' in parent && parent.propertyName === node) ||
    ts.isImportSpecifier(parent) ||
    ts.isTypeQueryNode(parent) ||
    ts.isTypeReferenceNode(parent) ||
    ts.isQualifiedName(parent)
  );
}

/** Whether the code around `value` only runs it, compares it or tests it. */
function isLookedAt(value: ts.Node): boolean {
  const { parent } = value;
  if (ts.isBinaryExpression(parent))
    switch (parent.operatorToken.kind) {
      case ts.SyntaxKind.EqualsEqualsToken:
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        return true;
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return parent.left === value;
      default:
        return false;
    }
  return (
    ts.isExpressionStatement(parent) ||
    ts.isVoidExpression(parent) ||
    ts.isTypeOfExpression(parent) ||
    ts.isPrefixUnaryExpression(parent) ||
    ts.isIfStatement(parent) ||
    ts.isWhileStatement(parent) ||
    ts.isDoStatement(parent) ||
    (ts.isConditionalExpression(parent) && parent.condition === value)
  );
}

/** Whether `node` gives the type `type` to a value, a function or a name, or reads a member of it. */
function givesType(node: ts.Node, type: ts.TypeNode): boolean {
  if (ts.isIndexedAccessTypeNode(node)) return node.objectType === type;
  return (
    (ts.isVariableDeclaration(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isPropertySignature(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isFunctionLike(node) ||
      ts.isAssertionExpression(node) ||
      ts.isSatisfiesExpression(node)) &&
    node.type === type
  );
}

/** Whether the value of `node` holds the value of the expression in it: an object, an array, a function or a choice of values. */
function handsOn(node: ts.Node): boolean {
  return (
    isWrapper(node) ||
    ts.isAwaitExpression(node) ||
    ts.isConditionalExpression(node) ||
    ts.isBinaryExpression(node) ||
    ts.isObjectLiteralExpression(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isShorthandPropertyAssignment(node) ||
    ts.isSpreadAssignment(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isSpreadElement(node) ||
    ts.isArrowFunction(node)
  );
}

/** A read of a member by a key that is no plain name, and the value or the type that it reads. */
function computedRead(
  node: ts.Node,
): { readonly read: ts.Node; readonly of: ts.Node } | undefined {
  if (ts.isElementAccessExpression(node))
    return ts.isStringLiteralLike(node.argumentExpression)
      ? undefined
      : { read: node, of: node.expression };
  if (ts.isIndexedAccessTypeNode(node))
    return ts.isLiteralTypeNode(node.indexType)
      ? undefined
      : { read: node, of: node.objectType };
  const read = patternRead(node);
  return read !== undefined && ts.isComputedPropertyName(read.key)
    ? { read: node, of: read.of }
    : undefined;
}

/** An expression that gives the value inside it, with another type or the same one. */
function isWrapper(
  node: ts.Node,
): node is
  | ts.AssertionExpression
  | ts.NonNullExpression
  | ts.ParenthesizedExpression
  | ts.SatisfiesExpression {
  return (
    ts.isAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node)
  );
}
