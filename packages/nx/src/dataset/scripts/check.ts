// The dataset target of `@zukhruf/nx/dataset` runs this in the project root:
// `node check.js` prints each reason that the folder is not a Hugging Face
// dataset whose card names every data file, and exits 1 when there is one
// (ADR 0037).
import {
  type DatasetProblem,
  validateDataset,
} from '@zukhruf/evals/hugging-face';
import { DirFileSystem } from '@zukhruf/fs';

const problems = await validateDataset(new DirFileSystem('.'));
for (const problem of problems) {
  console.error(describe(problem));
}
if (problems.length > 0) {
  process.exitCode = 1;
}

function describe(problem: DatasetProblem): string {
  switch (problem.kind) {
    case 'missing-card':
      return 'README.md: missing. A Hugging Face dataset has its card in README.md.';
    case 'refused-card':
      return `README.md: ${problem.error.message}`;
    case 'unmatched-path':
      return `README.md: the path ${problem.path} of the split ${problem.split} of the config ${problem.config} matches no data file.`;
    case 'undeclared-file':
      return `${problem.path}: no split of any config in README.md names this data file.`;
  }
}
