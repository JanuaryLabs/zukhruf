import {
  AST_NODE_TYPES,
  AST_TOKEN_TYPES,
  ESLintUtils,
  type TSESLint,
  type TSESTree,
} from '@typescript-eslint/utils';

import { eslintRule } from '../authoring/rule-module.ts';

const MARKER = /^\s*#(?:end)?region\b/u;
// VS Code also folds a marker with no `#`: the `folding.markers` of
// extensions/typescript-basics/language-configuration.json are
// `^\s*//\s*#?region\b` and `^\s*//\s*#?endregion\b`. With a space after the
// slashes that is also how a sentence starts, such as "region codes follow ISO
// 3166", so only the form with no space is a marker here.
const BARE_MARKER = /^(?:end)?region\b/u;

function isMarker({ type, value }: TSESTree.Comment): boolean {
  return (
    MARKER.test(value) ||
    (type === AST_TOKEN_TYPES.Line && BARE_MARKER.test(value))
  );
}

/** The `{…}` of a JSX child that holds `comment` and nothing else. */
function emptyContainer(
  sourceCode: Readonly<TSESLint.SourceCode>,
  comment: TSESTree.Comment,
): TSESTree.JSXExpressionContainer | undefined {
  const node = sourceCode.getNodeByRangeIndex(comment.range[0]);
  const container =
    node?.type === AST_NODE_TYPES.JSXEmptyExpression ? node.parent : node;
  return container?.type === AST_NODE_TYPES.JSXExpressionContainer &&
    container.expression.type === AST_NODE_TYPES.JSXEmptyExpression &&
    sourceCode.getCommentsInside(container).length === 1
    ? container
    : undefined;
}

/**
 * Whether the page shows the same text without `container`. JSX drops the
 * spaces around a line break and joins two lines of one text with a space, so
 * the texts on the two sides can become one text only when a line break ends
 * each side and one side is blank.
 */
function keepsText(
  sourceCode: Readonly<TSESLint.SourceCode>,
  container: TSESTree.JSXExpressionContainer,
): boolean {
  const { parent } = container;
  if (
    parent.type !== AST_NODE_TYPES.JSXElement &&
    parent.type !== AST_NODE_TYPES.JSXFragment
  ) {
    return false;
  }
  const index = parent.children.indexOf(container);
  const before = parent.children[index - 1];
  const after = parent.children[index + 1];
  if (
    before?.type !== AST_NODE_TYPES.JSXText ||
    after?.type !== AST_NODE_TYPES.JSXText
  ) {
    return true;
  }
  const textBefore = sourceCode.getText(before);
  const textAfter = sourceCode.getText(after);
  return (
    /\n[ \t]*$/u.test(textBefore) &&
    /^[ \t\r]*\n/u.test(textAfter) &&
    (/^[ \t\r\n]*$/u.test(textBefore) || /^[ \t\r\n]*$/u.test(textAfter))
  );
}

/** `[start, end)` with its line when nothing else is on it, and what replaces it. */
function removal(
  text: string,
  [start, end]: TSESTree.Range,
): { range: TSESTree.Range; replacement: string } {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', end);
  const lineEnd = newline === -1 ? text.length : newline;
  const before = text.slice(lineStart, start);
  const after = text.slice(end, lineEnd);
  if (after.trim() === '') {
    return before.trim() === ''
      ? {
          range: [lineStart, newline === -1 ? lineEnd : newline + 1],
          replacement: '',
        }
      : {
          range: [lineStart + before.trimEnd().length, end],
          replacement: '',
        };
  }
  if (before.trimEnd() === before && before !== '') {
    // The comment can be all that is between two words.
    return { range: [start, end], replacement: /^\s/u.test(after) ? '' : ' ' };
  }
  return {
    range: [start, end + after.length - after.trimStart().length],
    replacement: '',
  };
}

const rule = ESLintUtils.RuleCreator.withoutDocs({
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow the region markers of an editor' },
    fixable: 'code',
    schema: [],
    messages: {
      region:
        'A file that needs regions needs splitting. Delete the region marker, and move each part that stands alone to a file of its own.',
    },
  },
  create(context) {
    const { sourceCode } = context;

    function removeMarker(
      comment: TSESTree.Comment,
    ): TSESLint.ReportFixFunction | null {
      // The lines under the marker of a block comment can say more.
      if (comment.loc.start.line !== comment.loc.end.line) return null;
      const container = emptyContainer(sourceCode, comment);
      if (container && !keepsText(sourceCode, container)) return null;
      if (container && !isAloneOnItsLines(container)) {
        // The spaces beside a JSX child are text of the page.
        return (fixer) => fixer.remove(container);
      }
      const { range, replacement } = removal(
        sourceCode.text,
        (container ?? comment).range,
      );
      return (fixer) => fixer.replaceTextRange(range, replacement);
    }

    function isAloneOnItsLines({ loc }: TSESTree.Node): boolean {
      const first = sourceCode.lines[loc.start.line - 1] ?? '';
      const last = sourceCode.lines[loc.end.line - 1] ?? '';
      return (
        first.slice(0, loc.start.column).trim() === '' &&
        last.slice(loc.end.column).trim() === ''
      );
    }

    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          if (!isMarker(comment)) continue;
          context.report({
            loc: comment.loc,
            messageId: 'region',
            fix: removeMarker(comment),
          });
        }
      },
    };
  },
});

export default eslintRule(rule);
