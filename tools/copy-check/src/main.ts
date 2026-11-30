import { CopyLedgers } from './copy-ledgers.ts';
import { helperNearCopies } from './helper-near-copies.ts';
import { clonesBetweenTestFiles } from './test-file-clones.ts';

const workspace = process.cwd();
const ledgers = await CopyLedgers.read(workspace);
const unrecorded = (await clonesBetweenTestFiles(workspace)).filter(
  ({ first, second }) => !ledgers.records(first.name, second.name),
);
const unrecordedHelpers = (await helperNearCopies(workspace)).filter(
  ({ first, second }) => !ledgers.records(first.name, second.name),
);

if (unrecorded.length > 0) {
  console.error(
    `Copies in test files that no copy ledger records: ${unrecorded.length}`,
  );
  for (const { first, second, tokens } of unrecorded) {
    console.error(
      `  ${first.name}:${first.start}-${first.end} and ${second.name}:${second.start}-${second.end} (${tokens} tokens)`,
    );
  }
}
if (unrecordedHelpers.length > 0) {
  console.error(
    `Near copies of a helper that 3 or more test files of one package declare, that no copy ledger records: ${unrecordedHelpers.length}`,
  );
  for (const { helper, first, second, similarity } of unrecordedHelpers) {
    console.error(
      `  ${helper} in ${first.name}:${first.start}-${first.end} and ${second.name}:${second.start}-${second.end} (${similarity.toFixed(2)} alike)`,
    );
  }
}
if (unrecorded.length > 0 || unrecordedHelpers.length > 0) {
  console.error(
    'Add one line that names both files to docs/copied-code.md or docs/copied-from-*.md of the package, or move the code at its third place (root ADR 0001, rule 2).',
  );
  process.exitCode = 1;
}
