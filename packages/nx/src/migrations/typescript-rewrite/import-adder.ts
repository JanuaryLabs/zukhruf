import { ChangeType, type StringChange } from '@nx/devkit';
import * as ts from 'typescript';

import { deleteLines, moduleName, replaceNode } from './syntax.ts';

/** Whether the new code reads a name as a value or only as a type. */
export type Use = 'value' | 'type';

/** A name the new code imports under another name, since the file binds it. */
export interface Alias {
  readonly name: string;
  readonly module: string;
  readonly alias: string;
}

/**
 * The imports of the new code of one file, as TypeScript's own import adder
 * of its code fixes collects them: each rewrite asks for the name it writes,
 * and the imports are written once, after every rewrite of the file.
 *
 * Each name gets the name that cannot clash with a binding of the file
 * (#9212): the name the file imports it under from its module already; else
 * the name itself, when no identifier of the file reads so; else an alias,
 * the name after the scope of its module (ZukhrufSqliteDatabase,
 * zukhrufOpen), with 2, 3, … after it until no identifier of the file reads
 * so.
 */
export class ImportAdder<Name extends string> {
  readonly #modules: Readonly<Record<Name, string>>;
  readonly #removed: ReadonlyMap<string, ReadonlySet<string>>;
  readonly #needed = new Map<Name, Use>();
  readonly #aliases = new Map<Name, string>();
  readonly #locals = new Map<Name, string>();
  readonly #taken = new Set<string>();
  readonly #imported = new Map<Name, string>();

  /**
   * `modules` is the module that exports each name the new code can import;
   * `removed` the exports that each module no longer has, whose import goes
   * when the file no longer reads it.
   */
  constructor(
    source: ts.SourceFile,
    modules: Readonly<Record<Name, string>>,
    removed: ReadonlyMap<string, ReadonlySet<string>>,
  ) {
    this.#modules = modules;
    this.#removed = removed;
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) this.#taken.add(node.text);
      ts.forEachChild(node, collect);
    };
    collect(source);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const named = statement.importClause?.namedBindings;
      if (named === undefined || !ts.isNamedImports(named)) continue;
      const module = moduleName(statement);
      for (const element of named.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (
          this.#isName(imported) &&
          modules[imported] === module &&
          !this.#imported.has(imported)
        )
          this.#imported.set(imported, element.name.text);
      }
    }
  }

  /** The name the file gives `name`, without importing it. */
  local(name: Name): string {
    const known = this.#locals.get(name);
    if (known !== undefined) return known;
    const imported = this.#imported.get(name);
    let local = imported ?? name;
    if (imported === undefined && this.#taken.has(name)) {
      const alias = /^[a-z]/.test(name)
        ? `zukhruf${name.charAt(0).toUpperCase()}${name.slice(1)}`
        : `Zukhruf${name}`;
      local = alias;
      for (let suffix = 2; this.#taken.has(local); suffix += 1)
        local = `${alias}${suffix}`;
      this.#aliases.set(name, local);
    }
    this.#taken.add(local);
    this.#locals.set(name, local);
    return local;
  }

  /** The name the file gives `name`, which the new code reads as a value. */
  value(name: Name): string {
    const local = this.local(name);
    this.#needed.set(name, 'value');
    return local;
  }

  /** The name the file gives `name`, which the new code reads only as a type. */
  type(name: Name): string {
    const local = this.local(name);
    if (!this.#needed.has(name)) this.#needed.set(name, 'type');
    return local;
  }

  /** The module of each name the new code imports, in the order it asked. */
  modules(): string[] {
    return this.#needed
      .keys()
      .map((name) => this.#modules[name])
      .toArray();
  }

  /** Each name the new code imports under an alias, in the order it asked. */
  aliases(): Alias[] {
    return this.#needed
      .keys()
      .flatMap((name) => {
        const alias = this.#aliases.get(name);
        return alias === undefined
          ? []
          : [{ name, module: this.#modules[name], alias }];
      })
      .toArray();
  }

  /**
   * The changes to the imports of the rewritten file: each removed export
   * whose name the file no longer reads leaves its import, and each name the
   * new code reads is imported, as a value or as a type, into an import of
   * its module when the file has one.
   */
  changes(source: ts.SourceFile): StringChange[] {
    const used = new Set<string>();
    const collect = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
        return;
      if (ts.isIdentifier(node)) used.add(node.text);
      ts.forEachChild(node, collect);
    };
    collect(source);
    const imports = source.statements.filter(ts.isImportDeclaration);
    const missing = new Map(this.#needed);
    const changes: StringChange[] = [];
    const deleted = new Set<ts.ImportDeclaration>();
    for (const declaration of imports) {
      const module = moduleName(declaration);
      const clause = declaration.importClause;
      const named = clause?.namedBindings;
      if (
        module === undefined ||
        clause === undefined ||
        named === undefined ||
        !ts.isNamedImports(named)
      )
        continue;
      const typeOnlyClause = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
      const elements = named.elements.map((element) => ({
        imported: (element.propertyName ?? element.name).text,
        local: element.name.text,
        typeOnly: typeOnlyClause || element.isTypeOnly,
        text: element.getText(source),
      }));
      const removed = this.#removed.get(module);
      const kept = elements.filter(
        (element) =>
          removed === undefined ||
          !removed.has(element.imported) ||
          used.has(element.local),
      );
      let asValue = false;
      for (const [name, use] of missing) {
        if (this.#modules[name] !== module) continue;
        const local = this.local(name);
        const present = kept.find(
          (element) => element.imported === name && element.local === local,
        );
        if (present === undefined && typeOnlyClause && use === 'value')
          continue;
        if (present === undefined)
          kept.push({
            imported: name,
            local,
            typeOnly: use === 'type',
            text: specifier(name, local),
          });
        else if (present.typeOnly && use === 'value') {
          present.typeOnly = false;
          asValue = true;
        }
        missing.delete(name);
      }
      if (
        kept.length === elements.length &&
        !asValue &&
        kept.every((element, index) => element === elements[index])
      )
        continue;
      if (kept.length === 0 && clause.name === undefined) {
        changes.push(deleteLines(source, declaration));
        deleted.add(declaration);
        continue;
      }
      const typeOnly =
        typeOnlyClause && kept.every((element) => element.typeOnly);
      const specifiers = kept.map((element) => {
        const bare = element.text.replace(/^type\s+/, '');
        return element.typeOnly && !typeOnly ? `type ${bare}` : bare;
      });
      const head = [
        'import',
        typeOnly ? 'type' : undefined,
        clause.name === undefined ? undefined : `${clause.name.text},`,
      ]
        .filter((part) => part !== undefined)
        .join(' ');
      replaceNode(
        changes,
        source,
        declaration,
        `${head} { ${specifiers.join(', ')} } from ${declaration.moduleSpecifier.getText(source)};`,
      );
    }
    const added = Map.groupBy(
      [...missing].toSorted(
        ([a], [b]) =>
          this.#modules[a].localeCompare(this.#modules[b]) ||
          a.localeCompare(b),
      ),
      ([name]) => this.#modules[name],
    )
      .entries()
      .map(([module, group]) =>
        group.every(([, use]) => use === 'type')
          ? `import type { ${group.map(([each]) => specifier(each, this.local(each))).join(', ')} } from '${module}';`
          : `import { ${group.map(([each, use]) => `${use === 'type' ? 'type ' : ''}${specifier(each, this.local(each))}`).join(', ')} } from '${module}';`,
      )
      .toArray();
    if (added.length > 0) {
      const last = imports.findLast((declaration) => !deleted.has(declaration));
      const first = imports[0];
      if (last === undefined)
        changes.push({
          type: ChangeType.Insert,
          index:
            first === undefined
              ? afterShebang(source.text)
              : source.text.lastIndexOf('\n', first.getStart(source) - 1) + 1,
          text: `${added.join('\n')}\n`,
        });
      else
        changes.push({
          type: ChangeType.Insert,
          index: last.getEnd(),
          text: `\n${added.join('\n')}`,
        });
    }
    return changes;
  }

  #isName(text: string): text is Name {
    return Object.hasOwn(this.#modules, text);
  }
}

/** The start of the first line that Node reads as code. */
function afterShebang(text: string): number {
  const shebang = ts.getShebang(text);
  return shebang === undefined ? 0 : text.indexOf('\n', shebang.length) + 1;
}

/** The import specifier of an export under a local name. */
function specifier(imported: string, local: string): string {
  return imported === local ? imported : `${imported} as ${local}`;
}
