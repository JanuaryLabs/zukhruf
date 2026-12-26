import * as ts from 'typescript';

import { loadedModule, moduleName } from './syntax.ts';

export type Specifier = ts.ImportSpecifier | ts.ExportSpecifier;

interface NamedDeclaration<Form extends string, Node, Element extends ts.Node> {
  readonly form: Form;
  readonly node: Node;
  readonly module: ts.StringLiteral;
  /** `import type { … }` or `export type { … }`. */
  readonly typeOnly: boolean;
  readonly elements: ts.NodeArray<Element>;
  /** The last name, after which another name joins. */
  readonly last: Element;
}

interface NamedImport extends NamedDeclaration<
  'import',
  ts.ImportDeclaration,
  ts.ImportSpecifier
> {
  readonly clause: ts.ImportClause;
}

type NamedExport = NamedDeclaration<
  'export',
  ts.ExportDeclaration,
  ts.ExportSpecifier
>;

/** An import or a re-export of a module that lists at least one name. */
export type Declaration = NamedImport | NamedExport;

/** The declaration that a statement is: undefined for another statement, and for `import {} from '…'`, which names nothing. */
export function readDeclaration(
  statement: ts.Statement,
): Declaration | undefined {
  if (
    ts.isImportDeclaration(statement) &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.importClause?.namedBindings !== undefined &&
    ts.isNamedImports(statement.importClause.namedBindings)
  ) {
    const { elements } = statement.importClause.namedBindings;
    const last = elements.at(-1);
    if (last === undefined) return undefined;
    return {
      form: 'import',
      node: statement,
      clause: statement.importClause,
      module: statement.moduleSpecifier,
      typeOnly:
        statement.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword,
      elements,
      last,
    };
  }
  if (
    ts.isExportDeclaration(statement) &&
    statement.moduleSpecifier !== undefined &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.exportClause !== undefined &&
    ts.isNamedExports(statement.exportClause)
  ) {
    const { elements } = statement.exportClause;
    const last = elements.at(-1);
    if (last === undefined) return undefined;
    return {
      form: 'export',
      node: statement,
      module: statement.moduleSpecifier,
      typeOnly: statement.isTypeOnly,
      elements,
      last,
    };
  }
  return undefined;
}

/** The name a specifier takes from its module. */
export function exportedName(element: Specifier): string {
  return (element.propertyName ?? element.name).text;
}

/** `text` in the quotes of `module`. */
export function quoted(module: ts.StringLiteral, text: string): string {
  const quote = module.getText().startsWith("'") ? "'" : '"';
  return `${quote}${text}${quote}`;
}

interface Use<Kind extends string> {
  readonly kind: Kind;
  readonly module: string;
  /** Where the use starts in the text of the file. */
  readonly start: number;
}

/** A use that names one export of the module. */
interface Read<Kind extends string> extends Use<Kind> {
  readonly name: string;
}

/** A use that lists exports of the module, by the names the module gives them. */
interface Listing<Kind extends string> extends Use<Kind> {
  readonly names: readonly string[];
}

interface StringUse extends Use<'string'> {
  /** The literal, the part of a template or the JSX text that holds the path. */
  readonly node: ts.StringLiteral | ts.TemplateLiteralToken | ts.JsxText;
}

/** A use of a module that a rewrite of the named imports and re-exports at the top level of the file cannot follow. */
export type UnfollowedUse =
  /** `import('…')` as a value. */
  | Use<'import-call'>
  /** `import * as binding from '…'`, also in a `declare module` block or a JSDoc `@import`. */
  | Use<'namespace-import'>
  /** `binding.name`, where `binding` is a namespace import. */
  | Read<'namespace-read'>
  /** `export * from '…'` or `export * as name from '…'`. */
  | Use<'export-star'>
  /** The type `import('…')`, also in a JSDoc type. */
  | Use<'import-type'>
  /** The type `import('…').name`, also in a JSDoc type. */
  | Read<'import-type-read'>
  | StringUse
  /** `import { … } from '…'` or `export { … } from '…'` in a `declare module` block. */
  | Listing<'nested-declaration'>
  /** The JSDoc tag `@import { … } from '…'`. */
  | Listing<'jsdoc-import'>
  /** `/// <reference types="…" />`, which starts at its path. */
  | Use<'types-reference'>;

/**
 * Each use of `modules` that a rewrite of the named imports of the file
 * cannot follow: the reference directives first, then the others in the
 * order of the file. The file is parsed with its parent nodes set.
 */
export function unfollowedUses(
  source: ts.SourceFile,
  modules: ReadonlySet<string>,
): UnfollowedUse[] {
  const nodes = everyNode(source);
  const imports = namespacesByScope(nodes.filter(ts.isImportDeclaration));
  const tags = namespacesByScope(nodes.filter(ts.isJSDocImportTag));
  const paths = [...modules].map((module) => ({
    module,
    // `@acme/sql/pg-native` does not name `@acme/sql/pg`.
    named: new RegExp(`${RegExp.escape(module)}(?![\\w-])`),
  }));
  const usesAt = (node: ts.Node): UnfollowedUse[] => {
    const start = node.getStart(source);
    const module = namedModule(node);
    if (module !== undefined)
      return modules.has(module) ? classify(node, module, start) : [];
    if (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node)) {
      const [namespace, read] = ts.isPropertyAccessExpression(node)
        ? [node.expression, node.name]
        : [node.left, node.right];
      const from = ts.isIdentifier(namespace)
        ? (boundModule(imports, namespace) ?? boundModule(tags, namespace))
        : undefined;
      return from === undefined || !modules.has(from)
        ? []
        : [{ kind: 'namespace-read', module: from, start, name: read.text }];
    }
    if (
      (ts.isStringLiteral(node) ||
        ts.isTemplateLiteralToken(node) ||
        ts.isJsxText(node)) &&
      namedModule(node.parent) === undefined
    )
      return paths
        .filter(
          (path) => path.named.test(node.text) && !isPartOf(node, path.module),
        )
        .map((path) => ({ kind: 'string', module: path.module, start, node }));
    return [];
  };
  return [
    ...source.typeReferenceDirectives
      .filter(({ fileName }) => modules.has(fileName))
      .map(({ fileName, pos }) => ({
        kind: 'types-reference' as const,
        module: fileName,
        start: pos,
      })),
    ...nodes.flatMap(usesAt),
  ];
}

/** The modules of the namespaces that one scope, the file or a `declare module` block, binds, by their names. */
type NamespacesByScope = ReadonlyMap<ts.Node, ReadonlyMap<string, string>>;

function namespacesByScope(
  declarations: readonly (ts.ImportDeclaration | ts.JSDocImportTag)[],
): NamespacesByScope {
  const scopes = new Map<ts.Node, Map<string, string>>();
  for (const declaration of declarations) {
    const binding = namespaceBinding(declaration);
    const module = namedModule(declaration);
    const scope = ts.findAncestor(
      declaration,
      (node) => ts.isModuleBlock(node) || ts.isSourceFile(node),
    );
    if (binding === undefined || module === undefined || scope === undefined)
      continue;
    const bound = scopes.get(scope) ?? new Map<string, string>();
    scopes.set(scope, bound.set(binding, module));
  }
  return scopes;
}

/** The module of the namespace that `name` reads: the one its nearest scope binds. */
function boundModule(
  scopes: NamespacesByScope,
  name: ts.Identifier,
): string | undefined {
  const scope = ts.findAncestor(
    name,
    (node) => scopes.get(node)?.has(name.text) === true,
  );
  return scope && scopes.get(scope)?.get(name.text);
}

/** Whether a text is an option, an attribute or a quoted name of an `import()`, an import or a re-export of `module` itself. */
function isPartOf(text: ts.Node, module: string): boolean {
  return (
    ts.findAncestor(
      text,
      (node) => !ts.isImportTypeNode(node) && namedModule(node) === module,
    ) !== undefined
  );
}

/** The use that a node which names `module` as its module is; none when a rewrite of the imports follows it. */
function classify(
  node: ts.Node,
  module: string,
  start: number,
): UnfollowedUse[] {
  if (ts.isCallExpression(node))
    return [{ kind: 'import-call', module, start }];
  if (ts.isImportTypeNode(node))
    return node.qualifier === undefined
      ? [{ kind: 'import-type', module, start }]
      : [
          {
            kind: 'import-type-read',
            module,
            start,
            name: leftmost(node.qualifier),
          },
        ];
  if (namespaceBinding(node) !== undefined)
    return [{ kind: 'namespace-import', module, start }];
  if (ts.isJSDocImportTag(node)) {
    const bindings = node.importClause?.namedBindings;
    return bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0
      ? [
          {
            kind: 'jsdoc-import',
            module,
            start,
            names: bindings.elements.map(exportedName),
          },
        ]
      : [];
  }
  if (
    ts.isExportDeclaration(node) &&
    (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause))
  )
    return [{ kind: 'export-star', module, start }];
  if (
    !(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ||
    ts.isSourceFile(node.parent)
  )
    return [];
  const declaration = readDeclaration(node);
  return declaration === undefined
    ? []
    : [
        {
          kind: 'nested-declaration',
          module,
          start,
          names: [...declaration.elements].map(exportedName),
        },
      ];
}

/** The module that an import, a re-export, an `import()`, a type `import()` or a JSDoc `@import` names. */
function namedModule(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node)) return moduleName(node);
  if (ts.isJSDocImportTag(node))
    return ts.isStringLiteral(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : undefined;
  if (ts.isImportTypeNode(node))
    return ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
      ? node.argument.literal.text
      : undefined;
  return loadedModule(node);
}

/** The name that `import * as name` or `@import * as name` binds. */
function namespaceBinding(node: ts.Node): string | undefined {
  if (!ts.isImportDeclaration(node) && !ts.isJSDocImportTag(node))
    return undefined;
  const bindings = node.importClause?.namedBindings;
  return bindings !== undefined && ts.isNamespaceImport(bindings)
    ? bindings.name.text
    : undefined;
}

/**
 * Every node of the file in its order, those of its JSDoc too. TypeScript
 * gives one JSDoc comment to each node that starts after it (a statement and
 * its arrow function), and it counts once here.
 */
function everyNode(source: ts.SourceFile): ts.Node[] {
  const nodes: ts.Node[] = [];
  const comments = new Set<number>();
  const visit = (node: ts.Node): void => {
    for (const child of node.getChildren(source)) {
      if (!ts.isJSDoc(child) || comments.has(child.pos)) continue;
      comments.add(child.pos);
      visit(child);
    }
    nodes.push(node);
    // The other children of `import('…').name<…>` name its module and an
    // export of it, never a binding of the file.
    if (ts.isImportTypeNode(node)) node.typeArguments?.forEach(visit);
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return nodes;
}

function leftmost(name: ts.EntityName): string {
  return ts.isQualifiedName(name) ? leftmost(name.left) : name.text;
}
