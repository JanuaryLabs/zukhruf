import { basename } from 'node:path';

import type { Rule } from 'eslint';

import { isType } from '../authoring/ast.ts';
import { simpleCommands } from './command-scripts.ts';
import { commandLines, projectTargets, targetDefaults } from './targets.ts';

const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The revision that each `hf download` of `line` names, as written: `''` for
 * a download with no `--revision`.
 */
function downloadRevisions(line: string): string[] {
  return simpleCommands(line).flatMap((words) => {
    if (words[0] !== 'hf' || words[1] !== 'download') return [];
    const flag = words.findIndex(
      (word) => word === '--revision' || word.startsWith('--revision='),
    );
    if (flag === -1) return [''];
    const word = words[flag] ?? '';
    return [
      word === '--revision'
        ? (words[flag + 1] ?? '')
        : word.slice('--revision='.length),
    ];
  });
}

/**
 * Every remote Hugging Face read names a 40-character commit, so a rerun reads
 * the bytes the first run read. `hf download --revision` also takes a branch
 * or a tag, which move, and Nx cannot see an interpolated value, so the pin is
 * a literal commit in the command line.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require hf download in an Nx target to name a 40-character commit with --revision',
    },
    schema: [],
    messages: {
      missingRevision:
        'Target "{{target}}" runs hf download with no --revision, so it reads the head of the main branch, which moves. Every remote Hugging Face read names a 40-character commit: add --revision <commit sha>.',
      unpinnedRevision:
        'Target "{{target}}" runs hf download with --revision {{revision}}, which is not a 40-character commit: a branch or a tag moves, and a short sha or an interpolated value cannot be checked. Every remote Hugging Face read names a 40-character commit: write the full lowercase commit sha as a literal.',
    },
  },
  create(context) {
    return {
      'JSONExpressionStatement > JSONObjectExpression'(manifest: Rule.Node) {
        if (!isType(manifest, 'JSONObjectExpression')) return;
        const filename = context.physicalFilename;
        const targets =
          basename(filename) === 'nx.json'
            ? targetDefaults(manifest)
            : projectTargets(manifest, filename);
        for (const { name, target } of targets) {
          for (const line of commandLines(target)) {
            for (const revision of downloadRevisions(String(line['value']))) {
              if (COMMIT.test(revision)) continue;
              context.report(
                revision === ''
                  ? {
                      node: line,
                      messageId: 'missingRevision',
                      data: { target: name },
                    }
                  : {
                      node: line,
                      messageId: 'unpinnedRevision',
                      data: { target: name, revision },
                    },
              );
            }
          }
        }
      },
    };
  },
};

export default rule;
