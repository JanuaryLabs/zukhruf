import type { Rule, Scope } from 'eslint';

import {
  type AstNode,
  argumentsOf,
  identifierName,
  isAstNode,
  isMemberOf,
  isNodeProcess,
  isType,
  parentOf,
  propertyName,
  unwrap,
} from '../authoring/ast.ts';
import { entriesAt } from '../unknown-values.ts';

interface Alias {
  readonly name: string;
  readonly key: string;
  /** Whether the constant holds a number that is converted from the text. */
  readonly converted: boolean;
  readonly declarator: AstNode;
  readonly declaration: AstNode;
  readonly init: AstNode;
  readonly scope: Scope.Scope;
  readonly reads: readonly Read[];
}

interface Read {
  readonly node: AstNode;
  readonly scope: Scope.Scope;
}

interface Edit {
  readonly range: readonly [number, number];
  readonly text: string;
}

function rangeOf(node: AstNode): readonly [number, number] {
  if (!node.range) throw new TypeError(`The ${node.type} node has no range.`);
  return node.range;
}

function bindingOf(
  scope: Scope.Scope,
  name: string,
): Scope.Variable | undefined {
  for (let at: Scope.Scope | null = scope; at; at = at.upper) {
    const variable = at.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

/** Whether `name` is the one of the runtime, and not a binding of the file. */
function isGlobal(scope: Scope.Scope, name: string): boolean {
  return (bindingOf(scope, name)?.defs.length ?? 0) === 0;
}

function isProcessEnv(
  context: Rule.RuleContext,
  node: unknown,
): node is AstNode {
  const member = unwrap(node);
  return (
    isType(member, 'MemberExpression') &&
    propertyName(member) === 'env' &&
    isNodeProcess(context, member['object'])
  );
}

/** The variable that `process.env.X` reads, when the source fixes its name. */
function envKey(context: Rule.RuleContext, node: unknown): string | undefined {
  const member = unwrap(node);
  return isType(member, 'MemberExpression') &&
    isProcessEnv(context, member['object'])
    ? propertyName(member)
    : undefined;
}

/** Whether `callee` is `Number`, `parseInt` or `Number.parseInt`. */
function isNumberConversion(callee: unknown, scope: Scope.Scope): boolean {
  if (isType(callee, 'MemberExpression')) {
    return (
      identifierName(callee['object']) === 'Number' &&
      propertyName(callee) === 'parseInt' &&
      isGlobal(scope, 'Number')
    );
  }
  const name = identifierName(callee);
  return (name === 'Number' || name === 'parseInt') && isGlobal(scope, name);
}

function aliasedVariable(
  context: Rule.RuleContext,
  init: AstNode,
  scope: Scope.Scope,
): { key: string; converted: boolean } | undefined {
  const direct = envKey(context, init);
  if (direct !== undefined) return { key: direct, converted: false };
  const call = unwrap(init);
  if (
    !isType(call, 'CallExpression') ||
    !isNumberConversion(call['callee'], scope)
  ) {
    return undefined;
  }
  const [text, radix] = argumentsOf(call);
  const key = envKey(context, text);
  return key !== undefined && (radix === undefined || isType(radix, 'Literal'))
    ? { key, converted: true }
    : undefined;
}

function isWriteTarget(member: AstNode): boolean {
  const parent = parentOf(member);
  return (
    (isType(parent, 'AssignmentExpression') && parent['left'] === member) ||
    isType(parent, 'UpdateExpression') ||
    (isType(parent, 'UnaryExpression') && parent['operator'] === 'delete')
  );
}

function isExported({ declaration, reads }: Alias): boolean {
  return (
    isType(parentOf(declaration), 'ExportNamedDeclaration') ||
    reads.some(({ node }) => {
      const parent = parentOf(node);
      return (
        isType(parent, 'ExportSpecifier') ||
        isType(parent, 'ExportDefaultDeclaration') ||
        isType(parent, 'TSExportAssignment')
      );
    })
  );
}

/** The tokens after which a new statement starts, also without a semicolon. */
const STATEMENT_EDGES = new Set([';', '{', '}', ':']);
/** The tokens that continue the statement above when it has no semicolon. */
const CONTINUATIONS = new Set(['(', '[', '+', '-', '/']);

const EQUALITY = new Set<unknown>(['===', '!==', '==', '!=']);

/**
 * Whether `read` is a check whose result a constant holds, as in
 * `const signedIn = token !== undefined`. TypeScript narrows `token` by that
 * constant, and does not narrow `process.env.TOKEN` by it.
 */
function isNamedCheck(read: AstNode): boolean {
  let checks = false;
  let at = parentOf(read);
  while (
    isType(at, 'BinaryExpression') ||
    isType(at, 'UnaryExpression') ||
    isType(at, 'LogicalExpression')
  ) {
    checks ||= at['operator'] === '!' || EQUALITY.has(at['operator']);
    at = parentOf(at);
  }
  return checks && isType(at, 'VariableDeclarator');
}

function isAssertedType(init: unknown): boolean {
  return (
    isType(init, 'TSAsExpression') ||
    isType(init, 'TSSatisfiesExpression') ||
    isType(init, 'TSTypeAssertion')
  );
}

/** Whether `init` changes its meaning at the place of `read` without parentheses. */
function needsParentheses(init: AstNode, read: AstNode): boolean {
  const asserted = isAssertedType(init);
  if (!asserted && !isType(init, 'ChainExpression')) return false;
  const parent = parentOf(read);
  return (
    isMemberOf(parent, read) ||
    ((isType(parent, 'CallExpression') || isType(parent, 'NewExpression')) &&
      parent['callee'] === read) ||
    isType(parent, 'TSNonNullExpression') ||
    (asserted &&
      (isType(parent, 'BinaryExpression') ||
        isType(parent, 'UnaryExpression') ||
        isType(parent, 'AwaitExpression') ||
        isAssertedType(parent)))
  );
}

/**
 * The startup schema validates each variable once, so a constant that holds
 * `process.env.X` only gives the value a second name, and reads as a second
 * check. ADR 0038 says which constants stay, and why.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow a constant that only renames one process.env read — read process.env inline at the use site',
    },
    fixable: 'code',
    messages: {
      envAlias:
        'Do not give process.env.{{key}} a second name. Read it where `{{name}}` is used: the startup schema already validates it.',
    },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    const { text } = sourceCode;
    const candidates: Alias[] = [];
    /** The variables that the file writes; `undefined` when it writes one that the source does not name. */
    const writtenKeys = new Set<string | undefined>();

    /** Whether each name in `init` means the same thing at each read. */
    function keepsBindings({ init, scope, reads }: Alias): boolean {
      const names = sourceCode
        .getTokens(init)
        .filter(({ type }) => type === 'Identifier')
        .map(({ value }) => value);
      return reads.every((read) =>
        names.every(
          (name) => bindingOf(read.scope, name) === bindingOf(scope, name),
        ),
      );
    }

    /** Whether a comment is directly above the declaration, or on its lines. */
    function hasComment({ declaration }: Alias): boolean {
      const { loc } = declaration;
      if (!loc) return false;
      const previous = sourceCode.getTokenBefore(declaration);
      return sourceCode.getAllComments().some((comment) => {
        if (!comment.loc) return false;
        const onItsLines =
          comment.loc.end.line >= loc.start.line &&
          comment.loc.start.line <= loc.end.line;
        const above =
          comment.loc.end.line === loc.start.line - 1 &&
          previous?.loc.end.line !== comment.loc.start.line;
        return onItsLines || above;
      });
    }

    /**
     * Whether the statement below would continue the one above once the
     * declaration between them is gone, in code without semicolons.
     */
    function joinsStatements({ declaration }: Alias): boolean {
      const previous = sourceCode.getTokenBefore(declaration);
      const next = sourceCode.getTokenAfter(declaration);
      return (
        previous !== null &&
        next !== null &&
        !STATEMENT_EDGES.has(previous.value) &&
        (CONTINUATIONS.has(next.value) || next.type === 'Template')
      );
    }

    function isFixable(alias: Alias): boolean {
      const { declarator, declaration, init, reads } = alias;
      const id = declarator['id'];
      return (
        !isExported(alias) &&
        isAstNode(id) &&
        !isAstNode(id['typeAnnotation']) &&
        entriesAt(declaration, 'declarations').length === 1 &&
        Array.isArray(
          parentOf(declaration)?.[
            isType(parentOf(declaration), 'SwitchCase') ? 'consequent' : 'body'
          ],
        ) &&
        reads.every(
          ({ node }) =>
            isType(node, 'Identifier') &&
            !isType(parentOf(node), 'TSTypeQuery') &&
            !isType(parentOf(node), 'TSQualifiedName'),
        ) &&
        // TypeScript narrows no `process.env.X as T`, so a check of one read
        // would not reach the next.
        (reads.length < 2 || !isAssertedType(init)) &&
        keepsBindings(alias) &&
        !hasComment(alias) &&
        !joinsStatements(alias)
      );
    }

    /** The declaration, with its whole line when nothing else is on it. */
    function removal(declaration: AstNode): Edit {
      const [start, end] = rangeOf(declaration);
      const before = /[ \t]*$/v.exec(text.slice(0, start))?.[0] ?? '';
      const after = /^[ \t]*/v.exec(text.slice(end))?.[0] ?? '';
      const from = start - before.length;
      const to = end + after.length;
      const newline = /^\r?\n/v.exec(text.slice(to))?.[0] ?? '';
      const endsLine = newline !== '' || to === text.length;
      if (!endsLine) return { range: [start, to], text: '' };
      const startsLine = from === 0 || text[from - 1] === '\n';
      return {
        range: [from, startsLine ? to + newline.length : to],
        text: '',
      };
    }

    function editsOf({ name, declaration, init, reads }: Alias): Edit[] {
      const inlined = sourceCode.getText(init);
      return [
        removal(declaration),
        ...reads.map(({ node }): Edit => {
          const parent = parentOf(node);
          if (isType(parent, 'Property') && parent['shorthand'] === true) {
            return { range: rangeOf(node), text: `${name}: ${inlined}` };
          }
          const wrapped =
            needsParentheses(init, node) &&
            !(
              sourceCode.getTokenBefore(node)?.value === '(' &&
              sourceCode.getTokenAfter(node)?.value === ')'
            );
          return {
            range: rangeOf(node),
            text: wrapped ? `(${inlined})` : inlined,
          };
        }),
      ];
    }

    function isAlias(alias: Alias): boolean {
      const { key, converted, scope, reads } = alias;
      return (
        !writtenKeys.has(undefined) &&
        !writtenKeys.has(key) &&
        // The narrowing of process.env.X does not reach into a closure.
        reads.every(
          (read) => read.scope.variableScope === scope.variableScope,
        ) &&
        !(reads.length > 1 && reads.some(({ node }) => isNamedCheck(node))) &&
        (!converted || (reads.length === 1 && !isExported(alias)))
      );
    }

    return {
      VariableDeclarator(node) {
        if (!isAstNode(node)) return;
        const declaration = parentOf(node);
        const { init } = node;
        const name = identifierName(node['id']);
        if (
          !isType(declaration, 'VariableDeclaration') ||
          declaration['kind'] !== 'const' ||
          name === undefined ||
          !isAstNode(init)
        ) {
          return;
        }
        const aliased = aliasedVariable(
          context,
          init,
          sourceCode.getScope(node),
        );
        const [variable] = sourceCode.getDeclaredVariables(node);
        if (!aliased || !variable) return;
        candidates.push({
          name,
          ...aliased,
          declarator: node,
          declaration,
          init,
          scope: variable.scope,
          reads: variable.references.flatMap((reference) =>
            reference.init !== true && isAstNode(reference.identifier)
              ? [{ node: reference.identifier, scope: reference.from }]
              : [],
          ),
        });
      },
      MemberExpression(node) {
        if (!isAstNode(node) || !isWriteTarget(node)) return;
        if (isProcessEnv(context, node)) {
          writtenKeys.add(undefined);
        } else if (isProcessEnv(context, node['object'])) {
          writtenKeys.add(propertyName(node));
        }
      },
      CallExpression(node) {
        const { callee } = node;
        if (
          isType(callee, 'MemberExpression') &&
          identifierName(callee['object']) === 'Object' &&
          propertyName(callee) === 'assign' &&
          isProcessEnv(context, node.arguments[0])
        ) {
          writtenKeys.add(undefined);
        }
      },
      'Program:exit'() {
        const aliases = candidates.filter((alias) => isAlias(alias));
        // The edits of one report become one range, from the declaration to the
        // last read. Aliases whose ranges meet share the fix of the first one.
        const fixes: { owner: Alias; edits: Edit[]; end: number }[] = [];
        const planned = aliases
          .filter((alias) => isFixable(alias))
          .map((owner) => {
            const edits = editsOf(owner);
            return {
              owner,
              edits,
              start: Math.min(...edits.map(({ range }) => range[0])),
              end: Math.max(...edits.map(({ range }) => range[1])),
            };
          })
          .toSorted((a, b) => a.start - b.start);
        for (const { owner, edits, start, end } of planned) {
          const last = fixes.at(-1);
          if (last && start <= last.end) {
            last.edits.push(...edits);
            last.end = Math.max(last.end, end);
          } else {
            fixes.push({ owner, edits, end });
          }
        }
        for (const alias of aliases) {
          const { declarator, key, name } = alias;
          const edits = fixes.find(({ owner }) => owner === alias)?.edits;
          context.report({
            node: declarator,
            messageId: 'envAlias',
            data: { key, name },
            fix: edits
              ? (fixer) =>
                  edits.map((edit) =>
                    fixer.replaceTextRange([...edit.range], edit.text),
                  )
              : null,
          });
        }
      },
    };
  },
};

export default rule;
