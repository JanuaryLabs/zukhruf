import { ChangeType, type Tree, visitNotIgnoredFiles } from '@nx/devkit';
import * as ts from 'typescript';

import type { FileRewrite } from '../typescript-rewrite/file-rewrite.ts';
import { rewriteTypeScript } from '../typescript-rewrite/rewrite-typescript.ts';
import {
  deleteLines,
  loadedModule,
  moduleName,
} from '../typescript-rewrite/syntax.ts';

const name = 'name-docker-engine-api-types';

const DOCKER = '@zukhruf/docker';
const NAMESPACE = 'EngineApi';

const MARKDOWN = /\.mdx?$/;

/** DOCKER in any text: `@zukhruf/docker-lease` does not name it. */
const NAMED = new RegExp(`${RegExp.escape(DOCKER)}(?![\\w-])`);

const BY_NAME = `import each type by its own name from '${DOCKER}' (EngineApi.Volume is VolumeInspect)`;

const list = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/** `EngineApi.HostConfig`, in a type or, as a property access, in a heritage clause. */
type Member = ts.QualifiedName | ts.PropertyAccessExpression;

/** A type that the file reads through a name it gave the namespace. */
interface Use {
  readonly node: Member;
  readonly type: string;
}

/**
 * @zukhruf/docker has no namespace EngineApi: it exports each type of the
 * Engine API by its name, and EngineApi.Volume is VolumeInspect, because
 * Volume is the handle (#10138). In each TypeScript file of the repo, an
 * import of EngineApi, under its name or an alias, becomes an import of the
 * types that the file reads through it, and each read becomes the plain name.
 * A type whose name the file has already is imported under an alias.
 * `docker.EngineApi.X` of a namespace import or an `import … = require()`,
 * and `import('@zukhruf/docker').EngineApi.X`, lose the namespace in place.
 * What this cannot prove (a re-export, an export or an import alias of a
 * namespace import, an import of EngineApi inside `declare module`,
 * `typeof EngineApi`, an import alias of it, a comment, a string, a Markdown
 * file) stays, and is a next step with its file and its line. Each change is
 * a next step.
 */
export default async function nameDockerEngineApiTypes(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const { nextSteps } = await rewriteTypeScript<never>(tree, {
    name,
    reads: [DOCKER],
    imports: {},
    removed: new Map(),
    dependencies: { rangeOf: [DOCKER], onto: DOCKER, alongside: [] },
    rewrite,
  });
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!MARKDOWN.test(path)) return;
    if (
      path.split('/').some((part) => part === 'node_modules' || part === 'dist')
    )
      return;
    const text = tree.read(path, 'utf8');
    if (text === null || !NAMED.test(text)) return;
    nextSteps.push(...mentions(path, text, new Set()));
  });
  return { nextSteps };
}

function rewrite(file: FileRewrite<never>): void {
  const { source } = file;
  if (!NAMED.test(source.text)) return;
  const imports = source.statements.filter(
    (statement): statement is ts.ImportDeclaration =>
      ts.isImportDeclaration(statement) && moduleName(statement) === DOCKER,
  );
  /** The names the file gives EngineApi. */
  const locals = new Set(
    imports.flatMap((declaration) =>
      namespaceSpecifiers(declaration).map((element) => element.name.text),
    ),
  );
  /** The names of the whole module, by the scope that imports it: the file, or a `declare module` block. */
  const modules = new Map<ts.Node, ReadonlySet<string>>(
    [source, ...source.statements.flatMap(moduleBlock)].map((scope) => [
      scope,
      new Set(scope.statements.flatMap(moduleBinding)),
    ]),
  );

  const isLocal = (node: ts.Node | undefined): boolean =>
    node !== undefined && ts.isIdentifier(node) && locals.has(node.text);
  const isModule = (node: ts.Node): boolean =>
    ts.isIdentifier(node) &&
    ts.findAncestor(
      node,
      (scope) => modules.get(scope)?.has(node.text) === true,
    ) !== undefined;
  const isNamespace = (node: ts.Node | undefined): boolean => {
    if (node === undefined) return false;
    if (isLocal(node)) return true;
    if (!isMember(node)) return false;
    const { left, right } = parts(node);
    return isModule(left) && right === NAMESPACE;
  };

  const uses: Use[] = [];
  /** The names of EngineApi that a use by hand still reads, so their import stays. */
  const kept = new Set<string>();
  const stays = (node: ts.Node, namespace: ts.Node, what: string): void => {
    if (ts.isIdentifier(namespace)) kept.add(namespace.text);
    file.byHand(node, what, BY_NAME);
  };
  const exportsModule = (node: ts.Node): void => {
    file.nextStep(
      node,
      `re-exports every name of '${DOCKER}', which no longer exports ${NAMESPACE}; where a module reads ${NAMESPACE} through this file, read each type by its own name by hand (EngineApi.Volume is VolumeInspect).`,
    );
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (node.parent !== source && moduleName(node) === DOCKER)
        for (const element of namespaceSpecifiers(node))
          file.byHand(
            element,
            `imports ${NAMESPACE} inside declare module`,
            BY_NAME,
          );
      return;
    }
    if (ts.isExportDeclaration(node)) {
      visitExport(node);
      return;
    }
    if (
      (ts.isExportAssignment(node) && isModule(node.expression)) ||
      (ts.isImportEqualsDeclaration(node) &&
        requiresDocker(node) &&
        node.modifiers?.some(
          ({ kind }) => kind === ts.SyntaxKind.ExportKeyword,
        ) === true)
    ) {
      exportsModule(node);
      return;
    }
    if (ts.isExportAssignment(node) && isNamespace(node.expression)) {
      stays(node, node.expression, `exports the namespace ${NAMESPACE}`);
      return;
    }
    if (ts.isTypeQueryNode(node)) {
      const { exprName } = node;
      const read =
        ts.isQualifiedName(exprName) && isNamespace(exprName.left)
          ? exprName.left
          : exprName;
      if (isNamespace(read)) {
        stays(node, read, `reads typeof ${NAMESPACE}`);
        return;
      }
    }
    if (ts.isImportEqualsDeclaration(node)) {
      const { moduleReference } = node;
      if (isModule(moduleReference)) {
        file.nextStep(
          node,
          `gives another name to '${DOCKER}', which no longer exports ${NAMESPACE}; where code reads ${NAMESPACE} through that name, read each type by its own name by hand (EngineApi.Volume is VolumeInspect).`,
        );
        return;
      }
      // `import X = HostConfig` names a namespace, never a type.
      const read =
        ts.isQualifiedName(moduleReference) && isLocal(moduleReference.left)
          ? moduleReference.left
          : moduleReference;
      if (isNamespace(read)) {
        stays(node, read, `gives ${NAMESPACE} or a type of it another name`);
        return;
      }
    }
    if (ts.isImportTypeNode(node)) {
      visitImportType(node);
      // Its qualifier reads the module, never a name of the file.
      node.typeArguments?.forEach(visit);
      return;
    }
    if (isTypePosition(node)) {
      const { left, right } = parts(node);
      if (isLocal(left)) {
        uses.push({ node, type: typeName(right) });
        return;
      }
      if (isMember(left) && isNamespace(left)) {
        const text = `${file.text(parts(left).left)}.${typeName(right)}`;
        file.nextStep(node, `reads ${text} in place of ${file.text(node)}`);
        file.replace(node, text);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  const visitExport = (node: ts.ExportDeclaration): void => {
    const clause = node.exportClause;
    if (node.moduleSpecifier === undefined) {
      if (clause === undefined || !ts.isNamedExports(clause)) return;
      for (const element of clause.elements) {
        const local = element.propertyName ?? element.name;
        if (isLocal(local))
          stays(element, local, `exports the namespace ${NAMESPACE}`);
        else if (isModule(local)) exportsModule(element);
      }
      return;
    }
    if (loadedModule(node) !== DOCKER) return;
    if (clause === undefined || ts.isNamespaceExport(clause)) {
      exportsModule(node);
      return;
    }
    for (const element of clause.elements)
      if (importsNamespace(element))
        file.byHand(
          element,
          `re-exports ${NAMESPACE} of '${DOCKER}', which no longer exports it`,
          `re-export each type that a module reads through this file by its own name (EngineApi.Volume is VolumeInspect)`,
        );
  };
  const visitImportType = (node: ts.ImportTypeNode): void => {
    const { argument, qualifier } = node;
    if (
      qualifier === undefined ||
      !ts.isLiteralTypeNode(argument) ||
      !ts.isStringLiteral(argument.literal) ||
      argument.literal.text !== DOCKER
    )
      return;
    if (ts.isIdentifier(qualifier)) {
      if (qualifier.text === NAMESPACE)
        file.byHand(node, `names the namespace ${NAMESPACE}`, BY_NAME);
      return;
    }
    if (!ts.isIdentifier(qualifier.left) || qualifier.left.text !== NAMESPACE)
      return;
    const type = typeName(qualifier.right.text);
    file.nextStep(
      node,
      `reads ${type} of import('${DOCKER}') in place of ${file.text(qualifier)}`,
    );
    file.replace(qualifier, type);
  };
  visit(source);

  const bound = boundNames(source);
  const localOf = new Map<string, string>();
  for (const type of [...new Set(uses.map((use) => use.type))].toSorted()) {
    let local = type;
    while (bound.has(local)) local = `Zukhruf${local}`;
    localOf.set(type, local);
  }
  for (const { node, type } of uses)
    file.replace(node, String(localOf.get(type)));
  renameImports(file, imports, localOf, kept, uses.length);
  file.nextSteps.push(
    ...mentions(file.path, source.text, identifierStarts(source)),
  );
}

/**
 * The first import of EngineApi takes the types that the file reads, and
 * every import of it loses the namespace, unless a use by hand still reads it.
 */
function renameImports(
  file: FileRewrite<never>,
  imports: readonly ts.ImportDeclaration[],
  localOf: ReadonlyMap<string, string>,
  kept: ReadonlySet<string>,
  uses: number,
): void {
  const types = localOf
    .entries()
    .map(([type, local]) => (type === local ? type : `${type} as ${local}`))
    .toArray();
  let missing = types;
  for (const declaration of imports) {
    const clause = declaration.importClause;
    const bindings = clause?.namedBindings;
    if (
      clause === undefined ||
      bindings === undefined ||
      !ts.isNamedImports(bindings) ||
      !bindings.elements.some(importsNamespace)
    )
      continue;
    const typeOnly = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
    const unread: ts.ImportSpecifier[] = [];
    for (const element of bindings.elements.filter(importsNamespace)) {
      const stays = kept.has(element.name.text);
      if (missing.length > 0) {
        const specifiers = missing.map((type) =>
          typeOnly ? type : `type ${type}`,
        );
        if (stays) specifiers.push(file.text(element));
        file.replace(element, specifiers.join(', '));
        file.nextStep(
          element,
          `imports ${list.format(missing)} from '${DOCKER}' in place of ${NAMESPACE}, and renames ${uses === 1 ? 'its 1 use' : `its ${uses} uses`} in the file`,
        );
        missing = [];
      } else if (!stays) {
        unread.push(element);
        file.nextStep(
          element,
          `no longer imports ${NAMESPACE} from '${DOCKER}', since the file reads no type through it here`,
        );
      }
    }
    if (unread.length === bindings.elements.length)
      file.changes.push(deleteLines(file.source, declaration));
    else for (const element of unread) deleteSpecifier(file, element);
  }
}

/**
 * Deletes a specifier of an import that keeps others, and the comma after it.
 * A comment beside it stays, and so does the comma before a last specifier,
 * where it is a trailing one.
 */
function deleteSpecifier(
  file: FileRewrite<never>,
  element: ts.ImportSpecifier,
): void {
  const { source, changes } = file;
  changes.push(deleteLines(source, element));
  const comma = element.parent
    .getChildren(source)
    .flatMap((child) => child.getChildren(source))
    .find(
      ({ kind, pos }) =>
        kind === ts.SyntaxKind.CommaToken && pos === element.end,
    );
  if (comma === undefined) return;
  const start = comma.getStart(source);
  const spaces = source.text.slice(comma.end).search(/\S/);
  changes.push({
    type: ChangeType.Delete,
    start,
    length: comma.end + spaces - start,
  });
}

/** The block of a `declare module` or a namespace, whose statements can import too. */
function moduleBlock(statement: ts.Statement): ts.ModuleBlock[] {
  return ts.isModuleDeclaration(statement) &&
    statement.body !== undefined &&
    ts.isModuleBlock(statement.body)
    ? [statement.body]
    : [];
}

/** The name that `import * as` or `import … = require()` gives the whole of @zukhruf/docker. */
function moduleBinding(statement: ts.Statement): string[] {
  if (ts.isImportEqualsDeclaration(statement))
    return requiresDocker(statement) ? [statement.name.text] : [];
  if (!ts.isImportDeclaration(statement) || moduleName(statement) !== DOCKER)
    return [];
  const bindings = statement.importClause?.namedBindings;
  return bindings !== undefined && ts.isNamespaceImport(bindings)
    ? [bindings.name.text]
    : [];
}

function requiresDocker(node: ts.ImportEqualsDeclaration): boolean {
  const { moduleReference } = node;
  return (
    ts.isExternalModuleReference(moduleReference) &&
    ts.isStringLiteral(moduleReference.expression) &&
    moduleReference.expression.text === DOCKER
  );
}

/** The specifiers of an import that bind EngineApi. */
function namespaceSpecifiers(node: ts.ImportDeclaration): ts.ImportSpecifier[] {
  const bindings = node.importClause?.namedBindings;
  return bindings !== undefined && ts.isNamedImports(bindings)
    ? bindings.elements.filter(importsNamespace)
    : [];
}

function importsNamespace(
  element: ts.ImportSpecifier | ts.ExportSpecifier,
): boolean {
  return (element.propertyName ?? element.name).text === NAMESPACE;
}

/** The name that @zukhruf/docker exports a type of EngineApi under. */
function typeName(member: string): string {
  return member === 'Volume' ? 'VolumeInspect' : member;
}

function isMember(node: ts.Node): node is Member {
  return ts.isQualifiedName(node) || ts.isPropertyAccessExpression(node);
}

/** A member that names a type: any qualified name, and a property access only in a heritage clause. */
function isTypePosition(node: ts.Node): node is Member {
  return (
    ts.isQualifiedName(node) ||
    (ts.isPropertyAccessExpression(node) &&
      ts.isExpressionWithTypeArguments(node.parent))
  );
}

function parts(node: Member): { left: ts.Node; right: string } {
  return ts.isQualifiedName(node)
    ? { left: node.left, right: node.right.text }
    : { left: node.expression, right: node.name.text };
}

/**
 * The names that an import of a type cannot take: each name that the module
 * scope binds, each type that any scope declares, which would shadow the
 * import, and each type that the file reads by its plain name, which can be a
 * global one. A value inside a function does not clash with a type.
 */
function boundNames(source: ts.SourceFile): ReadonlySet<string> {
  const bound = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && binds(node)) bound.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return bound;
}

function binds(node: ts.Identifier): boolean {
  const { parent } = node;
  if (
    ts.isTypeReferenceNode(parent) ||
    ts.isExpressionWithTypeArguments(parent)
  )
    return true;
  if (
    ts.isClassLike(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isEnumDeclaration(parent) ||
    ts.isModuleDeclaration(parent) ||
    ts.isTypeParameterDeclaration(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isImportEqualsDeclaration(parent)
  )
    return parent.name === node;
  return (
    (ts.isVariableDeclaration(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent)) &&
    parent.name === node &&
    ts.findAncestor(parent.parent, ts.isFunctionLike) === undefined
  );
}

function identifierStarts(source: ts.SourceFile): ReadonlySet<number> {
  const starts = new Set<number>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) starts.add(node.getStart(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return starts;
}

/** A next step for each line of a text that names EngineApi outside the code at `code`. */
function mentions(
  path: string,
  text: string,
  code: ReadonlySet<number>,
): string[] {
  const lines = new Set(
    text
      .matchAll(/\bEngineApi\b/g)
      .filter(({ index }) => !code.has(index))
      .map(({ index }) => text.slice(0, index).split('\n').length),
  );
  return [...lines].map(
    (line) =>
      `${name}: ${path}:${line} names ${NAMESPACE} in text, so it stays; write each type by its own name by hand (EngineApi.Volume is VolumeInspect), or generate the file again.`,
  );
}
