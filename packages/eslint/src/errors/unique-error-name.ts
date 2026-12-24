import { relative, sep } from 'node:path';

import { ESLintUtils, type TSESTree } from '@typescript-eslint/utils';
import * as ts from 'typescript';

import { matchesAnyGlob } from '../authoring/path-scope.ts';
import { eslintRule } from '../authoring/rule-module.ts';
import { FIXTURES, TESTS, TEST_SUPPORT } from '../files.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';
import { isErrorScope } from './error-scope.ts';

/** Files the package does not ship: a test brands classes of its own. */
const NOT_SHIPPED = [...TESTS, ...TEST_SUPPORT, ...FIXTURES];

/** The methods of an ErrorScope that take the name of a key. */
const BRANDS = new Set(['brand', 'brandOperational', 'brandFamily']);

/** A brand of a name that an earlier brand of the package already took. */
interface Repeat {
  readonly name: string;
  /** The earlier brand. */
  readonly first: ts.CallExpression;
}

type Repeats = ReadonlyMap<ts.CallExpression, Repeat>;

// A program is the same object for each file of a run that it holds, and a
// new one after an edit, so each program is read once.
const repeatsByProgram = new WeakMap<ts.Program, Map<string, Repeats>>();

/**
 * The brands of the shipped files of `program` that the package at `root`
 * holds, by path and then by place in the file: each one whose name an earlier
 * one already took, with that earlier one.
 */
function packageRepeats(program: ts.Program, root: string): Repeats {
  const byRoot = repeatsByProgram.get(program) ?? new Map<string, Repeats>();
  repeatsByProgram.set(program, byRoot);
  const known = byRoot.get(root);
  if (known) return known;
  const checker = program.getTypeChecker();
  const firstByName = new Map<string, ts.CallExpression>();
  const repeats = new Map<ts.CallExpression, Repeat>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      BRANDS.has(node.expression.name.text) &&
      isErrorScope(checker.getTypeAtLocation(node.expression.expression))
    ) {
      // The types take only a literal name, so any other argument is skipped.
      const name = node.arguments[1];
      if (name && ts.isStringLiteralLike(name)) {
        const first = firstByName.get(name.text);
        if (first) repeats.set(node, { name: name.text, first });
        else firstByName.set(name.text, node);
      }
    }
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
  byRoot.set(root, repeats);
  return repeats;
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow two brands of one name in one package with an ErrorScope of @zukhruf/errors: the key of a brand is the package and the name',
    },
    schema: [],
    messages: {
      repeatedName:
        "The package {{package}} already brands the name '{{name}}' in {{file}}:{{line}}. The key of a brand is the package and the name, so two classes with one name answer `instanceof` for each other, in every copy of the package. Give each error class of the package a name of its own (@zukhruf/errors ADR 0002).",
    },
  },
  create(context) {
    // Throws the standard "requires type information" error without typed lint.
    const services = ESLintUtils.getParserServices(context);
    const own = nearestPackage(context.physicalFilename);
    if (!own) return {};
    return {
      CallExpression(node: TSESTree.CallExpression) {
        const repeat = packageRepeats(services.program, own.root).get(
          services.esTreeNodeToTSNodeMap.get(node),
        );
        if (!repeat) return;
        const { name, first } = repeat;
        const declaring = first.getSourceFile();
        context.report({
          node,
          messageId: 'repeatedName',
          data: {
            package: own.name,
            name,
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
