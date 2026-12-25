import { dirname, resolve } from 'node:path';

import type { Rule } from 'eslint';
import * as ts from 'typescript';

import {
  type AstNode,
  identifierName,
  isAstNode,
  isType,
} from '../authoring/ast.ts';
import { isRecord } from '../unknown-values.ts';
import { parsedFile } from '../workspace/parsed-file.ts';
import { projectOf } from '../workspace/project-manifest.ts';
import {
  relativeToWorkspace,
  workspaceRootOf,
} from '../workspace/workspace-root.ts';

/** The keys that the startup file declares, or why they cannot be read. */
type DeclaredEnv =
  { readonly keys: ReadonlySet<string> } | { readonly error: string };

/** The key and its property node, when `node` reads `process.env.<key>`. */
function processEnvRead(
  node: unknown,
): { key: string; property: AstNode } | undefined {
  if (
    !isType(node, 'MemberExpression') ||
    !isProcessEnvMember(node['object'])
  ) {
    return undefined;
  }
  const key = memberKey(node);
  const property = node['property'];
  if (key === undefined || key === '' || !isAstNode(property)) return undefined;
  return { key, property };
}

function memberKey(node: AstNode): string | undefined {
  const property = node['property'];
  if (node['computed'] !== true) {
    return identifierName(property);
  }

  if (isType(property, 'Literal') && typeof property['value'] === 'string') {
    return property['value'];
  }

  return undefined;
}

function isProcessEnvMember(node: unknown): boolean {
  return (
    isType(node, 'MemberExpression') &&
    memberKey(node) === 'env' &&
    identifierName(node['object']) === 'process'
  );
}

const DEFAULT_STARTUP_FILE = 'src/startup.ts';

/**
 * `settings.env.startupFile` names the startup file. It is a fact about the
 * repo, not a rule option, so a repo gives it without setting the rule again
 * and the `env` config keeps its files and ignores.
 */
function startupFileSetting(context: Rule.RuleContext): string {
  const envSettings = isRecord(context.settings)
    ? context.settings['env']
    : undefined;
  const startupFile = isRecord(envSettings)
    ? envSettings['startupFile']
    : undefined;
  if (startupFile === undefined) {
    return DEFAULT_STARTUP_FILE;
  }
  if (typeof startupFile !== 'string') {
    throw new TypeError(
      'no-undeclared-process-env: settings.env.startupFile must be a string.',
    );
  }
  return startupFile;
}

/**
 * A relative `startupFile` is read from the linted file's project, so the same
 * schema is found whether ESLint runs from the project folder (`nx lint`) or
 * from the workspace root (an editor). An absolute one is used as is.
 */
function resolveStartupPath(
  context: Rule.RuleContext,
  startupFile: string,
): string {
  const filename = resolve(context.cwd, context.physicalFilename);
  const base =
    projectOf(filename)?.root ??
    workspaceRootOf(dirname(filename)) ??
    context.cwd;
  return resolve(base, startupFile);
}

function staticPropertyName(name: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }

  return undefined;
}

function zodObjectLiteral(
  node: ts.Expression,
): ts.ObjectLiteralExpression | undefined {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'z' &&
    node.expression.name.text === 'object'
  ) {
    const [schema] = node.arguments;
    return schema && ts.isObjectLiteralExpression(schema) ? schema : undefined;
  }

  return undefined;
}

/** The keys of `const env = z.object({...})`; undefined when `source` has none. */
function envSchemaKeys(source: ts.SourceFile): ReadonlySet<string> | undefined {
  const schemas: ts.ObjectLiteralExpression[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'env' &&
      node.initializer
    ) {
      const objectLiteral = zodObjectLiteral(node.initializer);
      if (objectLiteral) schemas.push(objectLiteral);
    }

    ts.forEachChild(node, visit);
  }

  visit(source);

  if (schemas.length === 0) return undefined;

  const keys = new Set<string>();
  for (const property of schemas.flatMap((schema) => [...schema.properties])) {
    if (
      ts.isPropertyAssignment(property) ||
      ts.isShorthandPropertyAssignment(property) ||
      ts.isMethodDeclaration(property)
    ) {
      const key = staticPropertyName(property.name);
      if (key !== undefined) keys.add(key);
    }
  }
  return keys;
}

const declaredKeys = parsedFile(envSchemaKeys);

function declaredEnv(startupPath: string): DeclaredEnv {
  try {
    const keys = declaredKeys(startupPath);
    return keys === undefined
      ? {
          error: `Could not find "const env = z.object(...)" in ${startupPath}`,
        }
      : { keys };
  } catch (error) {
    return { error: Error.isError(error) ? error.message : String(error) };
  }
}

/**
 * The startup file validates the environment once, at boot, with
 * `const env = z.object({...})`. A `process.env` key read without being
 * declared there skips that check: a missing or malformed value surfaces late,
 * at the read, instead of failing the boot. The schema is parsed with the
 * TypeScript compiler API, so the rule needs no type information.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require every process.env key to be declared in the startup env schema',
    },
    messages: {
      startupUnavailable:
        'Could not validate process.env usage because the startup env schema is unavailable: {{error}}',
      undeclaredEnv:
        'Declare {{key}} in {{startupFile}} before using process.env.{{key}}.',
    },
    schema: [],
  },
  create(context) {
    const startupPath = resolveStartupPath(
      context,
      startupFileSetting(context),
    );
    const declared = declaredEnv(startupPath);

    if ('error' in declared) {
      const { error } = declared;
      // One report per file, on its first read of process.env.
      const reads: AstNode[] = [];
      return {
        MemberExpression(node) {
          const read = processEnvRead(node);
          if (read) reads.push(read.property);
        },
        'Program:exit'() {
          const [first] = reads;
          if (first) {
            context.report({
              node: first,
              messageId: 'startupUnavailable',
              data: { error },
            });
          }
        },
      };
    }

    return {
      MemberExpression(node) {
        const read = processEnvRead(node);
        if (!read || declared.keys.has(read.key)) return;
        context.report({
          node: read.property,
          messageId: 'undeclaredEnv',
          data: {
            key: read.key,
            startupFile: relativeToWorkspace(startupPath),
          },
        });
      },
    };
  },
};

export default rule;
