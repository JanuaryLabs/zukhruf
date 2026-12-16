import markdown from '@eslint/markdown';

import { type Concept, enable } from '../concept.ts';
import { MARKDOWN, RECORDED_MARKDOWN } from '../files.ts';
import noLineCitation from './no-line-citation.ts';

const rules = {
  'no-line-citation': noLineCitation,
};

/** The Markdown docs of a repo: how they cite the repo's own code. */
export const markdownDocs: Concept = {
  name: 'markdown',
  applies: 'everywhere',
  rules,
  config: (plugins) => [
    { name: 'zukhruf/markdown/plugins', plugins: { ...plugins, markdown } },
    {
      name: 'zukhruf/markdown',
      files: MARKDOWN,
      ignores: RECORDED_MARKDOWN,
      language: 'markdown/gfm',
      rules: enable(rules),
    },
  ],
};
