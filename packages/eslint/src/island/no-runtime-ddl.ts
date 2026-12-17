import {
  ASTUtils,
  ESLintUtils,
  type TSESLint,
  type TSESTree,
} from '@typescript-eslint/utils';
import * as ts from 'typescript';

import { outsidePackages } from '../authoring/owner.ts';
import { eslintRule } from '../authoring/rule-module.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';
import { isRecord } from '../unknown-values.ts';
import { projectOf } from '../workspace/project-manifest.ts';

/** The packages whose declarations a host applies (schema-drift ADR 0007). */
const DRIFT_PACKAGES = new Set([
  '@zukhruf/schema-drift',
  '@zukhruf/sqlite-drift',
]);
/** The package whose databases provision a store's declaration (root ADR 0016). */
const DATABASE_PACKAGES = new Set(['@zukhruf/database']);
const DRIFT_IMPORT = /^@zukhruf\/(?:schema-drift|sqlite-drift)(?:\/|$)/;
const DECLARATION_CLASS = /^(?:Sqlite|Postgres|SqlServer)Declaration$/;
const DECLARATION_IMPORT = /^(?:Sqlite|Postgres|SqlServer)?Declaration$/;

/** Stands for an interpolation whose value the rule cannot read. */
const PLACEHOLDER = '\u0001';

const DDL =
  /^(?<verb>create|alter|drop)\s+(?:or\s+(?:replace|alter)\s+)?(?:(?:unique|clustered|nonclustered)\s+)*(?:(?<temp>temp|temporary)\s+|(?:virtual|materialized)\s+)?(?<kind>table|index|view|sequence)\b\s*(?:if\s+(?:not\s+)?exists\s+)?(?<name>\S*)/i;

interface Statement {
  readonly verb: string;
  readonly kind: string;
}

const stripComments = (sql: string) =>
  sql.replaceAll(/\/\*[\s\S]*?\*\//g, ' ').replaceAll(/--[^\n]*/g, ' ');

/**
 * The statements of `text` that make, change or drop a kept object whose name
 * holds a literal part. A statement starts the text, follows a semicolon or
 * starts a line, in any case; elsewhere, as inside a T-SQL IF or EXEC, its
 * verb must be upper case, so prose such as "cannot create table" is no SQL.
 */
function keptDdl(text: string): Statement[] {
  const found: Statement[] = [];
  for (const piece of stripComments(text).split(
    /;|\n|(?<!\bOR\s+)(?=\b(?:CREATE|ALTER|DROP)\s)/,
  )) {
    const statement = piece.trim();
    const match = DDL.exec(statement);
    const groups = match?.groups;
    if (!match || !groups?.['verb'] || !groups['kind']) continue;
    if (groups['temp']) continue;
    const kind = groups['kind'].toUpperCase();
    let name = (groups['name'] ?? '').replace(/[("]+$/, '');
    if (kind === 'INDEX') {
      // SQLite names the schema of an index on the index, and refuses it on
      // the table: CREATE INDEX temp.by_state ON batch (state).
      if (/^temp\./i.test(name)) continue;
      const rest = statement.slice(match[0].length);
      const table =
        /\bon\s+(\S+?)\s*\(/i.exec(rest) ?? /\bon\s+(\S+)/i.exec(rest);
      if (table?.[1]) name = table[1];
    }
    // A SQL Server #table, or an object of SQLite's temp or Postgres's
    // pg_temp schema, lives for one session.
    if (/^\[?#/.test(name) || /^(?:temp|pg_temp)\./i.test(name)) continue;
    // A name made only of interpolations comes from data: a per-call object,
    // such as the table of one stream that a destination loads.
    if (name.replaceAll(PLACEHOLDER, '').replaceAll(/[."[\]`]/g, '') === '') {
      continue;
    }
    found.push({ verb: groups['verb'].toUpperCase(), kind });
  }
  return found;
}

/**
 * Whether `declaration` is in one of `packages`: a called `apply` declared in
 * @zukhruf/schema-drift or @zukhruf/sqlite-drift is the apply of a declaration.
 */
function isInPackage(
  declaration: ts.Declaration | undefined,
  packages: ReadonlySet<string>,
): boolean {
  if (declaration === undefined) return false;
  const owner = projectOf(declaration.getSourceFile().fileName)?.name;
  return owner !== undefined && packages.has(owner);
}

/**
 * Whether `property` names a method of a class of @zukhruf/database. A call on
 * its `Database` union names the method of each engine's class.
 */
function isDatabaseMethod(property: ts.Node, checker: ts.TypeChecker): boolean {
  const declarations = checker.getSymbolAtLocation(property)?.declarations;
  return (
    declarations !== undefined &&
    declarations.length > 0 &&
    declarations.every(
      (declaration) =>
        ts.isClassLike(declaration.parent) &&
        isInPackage(declaration, DATABASE_PACKAGES),
    )
  );
}

/**
 * Whether `node` is the host's entry point to the package's declarations: a
 * function named `install` that its module exports, or a public static
 * method named `install` of a class that its module exports. The host calls
 * it, as River's rivermigrate and graphile-worker's runMigrations are called.
 */
function isInstall(node: ts.Node, checker: ts.TypeChecker): boolean {
  if (ts.isFunctionDeclaration(node)) {
    return node.name?.text === 'install' && isExported(node, checker);
  }
  if (
    !ts.isMethodDeclaration(node) ||
    !ts.isIdentifier(node.name) ||
    node.name.text !== 'install' ||
    !ts.isClassDeclaration(node.parent)
  ) {
    return false;
  }
  const flags = ts.getCombinedModifierFlags(node);
  return (
    (flags & ts.ModifierFlags.Static) !== 0 &&
    (flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0 &&
    isExported(node.parent, checker)
  );
}

/** Whether the module of `node` exports it: with `export`, or in an export list. */
function isExported(
  node: ts.FunctionDeclaration | ts.ClassDeclaration,
  checker: ts.TypeChecker,
): boolean {
  if ((ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0) {
    return true;
  }
  const own = node.name && checker.getSymbolAtLocation(node.name);
  const module = checker.getSymbolAtLocation(node.getSourceFile());
  if (!own || !module) return false;
  return checker
    .getExportsOfModule(module)
    .some(
      (exported) =>
        (exported.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(exported)
          : exported) === own,
    );
}

/** Whether `node` is inside the body of an install entry point. */
function isInInstall(node: ts.Node, checker: ts.TypeChecker): boolean {
  for (let outer = node.parent; outer !== undefined; outer = outer.parent) {
    if (isInstall(outer, checker)) return true;
  }
  return false;
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow DDL that library code runs at run time, outside a declaration of @zukhruf/schema-drift, and the apply of a declaration in library code',
    },
    schema: [],
    messages: {
      ddl: '`{{verb}} {{kind}}` in library code runs DDL at run time. Give its statements to the provision() of the @zukhruf/database that the store takes, at the first operation of the store, so the database applies or checks them (root ADR 0016).',
      apply:
        'A library does not apply a declaration: a store gives its statements to the provision() of the @zukhruf/database that it takes (root ADR 0016).',
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const checker = services.program.getTypeChecker();
    const source = context.sourceCode;
    const candidates: {
      node: TSESTree.Literal | TSESTree.TemplateLiteral;
      statement: Statement;
    }[] = [];
    const declared = new Set<TSESTree.Node>();
    const declarationNames = new Set<string>();

    // Every literal that `node` holds or names through a variable of this
    // file: the statements that flow into a declaration.
    function markDeclared(
      node: TSESTree.Node,
      seen = new Set<TSESTree.Node>(),
    ) {
      if (seen.has(node)) return;
      seen.add(node);
      if (node.type === 'Literal' || node.type === 'TemplateLiteral') {
        declared.add(node);
      }
      if (node.type === 'Identifier') {
        for (const definition of ASTUtils.findVariable(
          source.getScope(node),
          node,
        )?.defs ?? []) {
          if (
            definition.node.type === 'VariableDeclarator' &&
            definition.node.init
          ) {
            markDeclared(definition.node.init, seen);
          }
        }
        return;
      }
      for (const key of source.visitorKeys[node.type] ?? []) {
        const child = isRecord(node) ? node[key] : undefined;
        for (const item of Array.isArray(child) ? child : [child]) {
          if (isNode(item)) markDeclared(item, seen);
        }
      }
    }

    // The text of an interpolation: a string const of this file, a template
    // of such values, or a call on string literals (a fixed name such as
    // `inWarehouse('_elt_writers')`, whose own part the call adds).
    function interpolated(
      expression: TSESTree.Node,
      seen: Set<TSESTree.Node>,
    ): string | undefined {
      if (seen.has(expression)) return undefined;
      seen.add(expression);
      if (expression.type === 'Literal') {
        return typeof expression.value === 'string'
          ? expression.value
          : undefined;
      }
      if (expression.type === 'TemplateLiteral') {
        return readText(expression, seen);
      }
      if (
        expression.type === 'CallExpression' &&
        expression.arguments.length > 0 &&
        expression.arguments.every(
          (argument) =>
            argument.type === 'Literal' && typeof argument.value === 'string',
        )
      ) {
        return (
          PLACEHOLDER +
          expression.arguments
            .map((argument) =>
              argument.type === 'Literal' ? String(argument.value) : '',
            )
            .join('')
        );
      }
      if (expression.type !== 'Identifier') return undefined;
      const definition = ASTUtils.findVariable(
        source.getScope(expression),
        expression,
      )?.defs[0];
      if (
        definition?.node.type !== 'VariableDeclarator' ||
        definition.parent?.type !== 'VariableDeclaration' ||
        definition.parent.kind !== 'const' ||
        !definition.node.init
      ) {
        return undefined;
      }
      return interpolated(definition.node.init, seen);
    }

    function readText(
      node: TSESTree.Literal | TSESTree.TemplateLiteral,
      seen = new Set<TSESTree.Node>(),
    ): string | undefined {
      if (node.type === 'Literal') {
        return typeof node.value === 'string' ? node.value : undefined;
      }
      return node.quasis
        .map((quasi, index) => {
          const expression = node.expressions[index];
          return (
            (quasi.value.cooked ?? quasi.value.raw) +
            (expression
              ? (interpolated(expression, new Set(seen)) ?? PLACEHOLDER)
              : '')
          );
        })
        .join('');
    }

    function inspect(node: TSESTree.Literal | TSESTree.TemplateLiteral) {
      // A literal inside a template is read as part of that template.
      if (node.type === 'Literal' && node.parent.type === 'TemplateLiteral') {
        return;
      }
      const text = readText(node);
      const [statement] = text === undefined ? [] : keptDdl(text);
      if (statement) candidates.push({ node, statement });
    }

    return {
      Literal: inspect,
      TemplateLiteral: inspect,
      ImportDeclaration(node) {
        if (!DRIFT_IMPORT.test(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === 'ImportSpecifier' &&
            DECLARATION_IMPORT.test(
              specifier.imported.type === 'Identifier'
                ? specifier.imported.name
                : specifier.imported.value,
            )
          ) {
            declarationNames.add(specifier.local.name);
          }
        }
      },
      NewExpression(node) {
        if (
          node.callee.type === 'Identifier' &&
          (DECLARATION_CLASS.test(node.callee.name) ||
            declarationNames.has(node.callee.name))
        ) {
          for (const argument of node.arguments) markDeclared(argument);
        }
      },
      CallExpression(node) {
        if (
          node.callee.type !== 'MemberExpression' ||
          node.callee.computed ||
          node.callee.property.type !== 'Identifier'
        ) {
          return;
        }
        // The database provisions the declaration that a store gives it.
        if (node.callee.property.name === 'provision') {
          const [declaration] = node.arguments;
          if (
            declaration !== undefined &&
            isDatabaseMethod(
              services.esTreeNodeToTSNodeMap.get(node.callee.property),
              checker,
            )
          ) {
            markDeclared(declaration);
          }
          return;
        }
        if (node.callee.property.name !== 'apply') return;
        const call = services.esTreeNodeToTSNodeMap.get(node);
        // An install entry point is the host's apply.
        if (isInInstall(call, checker)) return;
        if (
          isInPackage(
            checker.getResolvedSignature(call)?.declaration,
            DRIFT_PACKAGES,
          )
        ) {
          context.report({ node: node.callee.property, messageId: 'apply' });
        }
      },
      'Program:exit'() {
        for (const { node, statement } of candidates) {
          if (declared.has(node)) continue;
          context.report({ node, messageId: 'ddl', data: { ...statement } });
        }
      },
    } satisfies TSESLint.RuleListener;
  },
});

function isNode(value: unknown): value is TSESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof value.type === 'string'
  );
}

// Applying a declaration is the job of @zukhruf/schema-drift (its ADR 0007)
// and of @zukhruf/database, which provisions each store's declaration (root
// ADR 0016), and @zukhruf/testing makes the databases of tests.
export default scopedRule(
  eslintRule(rule),
  outsidePackages([
    '@zukhruf/database',
    '@zukhruf/schema-drift',
    '@zukhruf/testing',
  ]),
);
