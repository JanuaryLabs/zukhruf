import { relative, sep } from 'node:path';

import { ESLintUtils, type TSESTree } from '@typescript-eslint/utils';
import * as ts from 'typescript';

import { matchesAnyGlob } from '../authoring/path-scope.ts';
import { eslintRule } from '../authoring/rule-module.ts';
import { FIXTURES, TESTS, TEST_SUPPORT } from '../files.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';
import { isErrorScope } from './error-scope.ts';

/** Files the package does not ship: a test builds scopes of its own. */
const NOT_SHIPPED = [...TESTS, ...TEST_SUPPORT, ...FIXTURES];

type Scopes = readonly ts.NewExpression[];

// A program is the same object for each file of a run that it holds, and a
// new one after an edit, so each program is read once.
const scopesByProgram = new WeakMap<ts.Program, Map<string, Scopes>>();

/**
 * Each `new ErrorScope(…)` of the shipped files of `program` that the package
 * at `root` holds, by path and then by place in the file.
 */
function packageScopes(program: ts.Program, root: string): Scopes {
  const byRoot = scopesByProgram.get(program) ?? new Map<string, Scopes>();
  scopesByProgram.set(program, byRoot);
  const known = byRoot.get(root);
  if (known) return known;
  const checker = program.getTypeChecker();
  const found: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      isErrorScope(checker.getTypeAtLocation(node))
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  const files = program
    .getSourceFiles()
    .filter(
      (file) =>
        !file.isDeclarationFile &&
        !program.isSourceFileFromExternalLibrary(file) &&
        !matchesAnyGlob(file.fileName, NOT_SHIPPED) &&
        nearestPackage(file.fileName)?.root === root,
    )
    .toSorted((a, b) => (a.fileName < b.fileName ? -1 : 1));
  for (const file of files) visit(file);
  byRoot.set(root, found);
  return found;
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a second ErrorScope of @zukhruf/errors in one package: the package brands each of its error classes with one scope',
    },
    schema: [],
    messages: {
      secondScope:
        'The package {{name}} already declares its ErrorScope in {{file}}:{{line}}. A scope refuses a second brand of one name only among its own brands, so with two scopes two classes of the package can take one key and answer `instanceof` for each other. Brand every error class of the package with that one scope (@zukhruf/errors ADR 0002).',
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const own = nearestPackage(context.physicalFilename);
    if (!own) return {};
    return {
      NewExpression(node: TSESTree.NewExpression) {
        const scopes = packageScopes(services.program, own.root);
        const [first] = scopes;
        const scope = services.esTreeNodeToTSNodeMap.get(node);
        if (!first || first === scope || !scopes.includes(scope)) return;
        const declaring = first.getSourceFile();
        context.report({
          node,
          messageId: 'secondScope',
          data: {
            name: own.name,
            file: relative(own.root, declaring.fileName).split(sep).join('/'),
            line:
              declaring.getLineAndCharacterOfPosition(first.getStart()).line +
              1,
          },
        });
      },
    };
  },
});

export default eslintRule(rule);
