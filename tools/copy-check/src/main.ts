import { blockCopies } from './block-copies.ts';
import { CopyLedgers } from './copy-ledgers.ts';
import { type HelperNearCopy, helperCopies } from './helper-near-copies.ts';

const workspace = process.cwd();
const ledgers = await CopyLedgers.read(workspace);
const unrecordedBlocks = (await blockCopies(workspace)).filter(
  ({ first, second, names }) =>
    !ledgers.records(first.name, second.name, names),
);
const helpers = await helperCopies(workspace);
const unrecorded = (copies: readonly HelperNearCopy[]) =>
  copies.filter(
    ({ first, second, names }) =>
      !ledgers.records(first.name, second.name, names),
  );
const unrecordedHelpers = [
  {
    title:
      'Near copies of a helper that 3 or more test files of one package declare',
    copies: unrecorded(helpers.tests),
  },
  {
    title: 'Near copies of a helper that 2 or more shipped files declare',
    copies: unrecorded(helpers.shipped),
  },
  {
    title: 'Shipped helpers of two names whose bodies match token for token',
    copies: unrecorded(helpers.renamed),
  },
];

if (unrecordedBlocks.length > 0) {
  console.error(
    `Copies between two source files that no copy ledger records: ${unrecordedBlocks.length}`,
  );
  for (const { first, second, tokens, names } of unrecordedBlocks) {
    console.error(
      `  ${first.name}:${first.start}-${first.end} and ${second.name}:${second.start}-${second.end} (${tokens} tokens${names.size > 0 ? `; ${Array.from(names, (name) => `"${name}"`).join(', ')}` : ''})`,
    );
  }
}
for (const { title, copies } of unrecordedHelpers) {
  if (copies.length === 0) continue;
  console.error(`${title}, that no copy ledger records: ${copies.length}`);
  for (const { names, first, second, similarity } of copies) {
    console.error(
      `  ${names.join(' and ')} in ${first.name}:${first.start}-${first.end} and ${second.name}:${second.start}-${second.end} (${similarity.toFixed(2)} alike)`,
    );
  }
}
if (
  unrecordedBlocks.length > 0 ||
  unrecordedHelpers.some(({ copies }) => copies.length > 0)
) {
  console.error(
    'Add one line to docs/copied-code.md or docs/copied-from-*.md of the package that names both files and the copy (its helper, a declaration it spans or its test), or move the code at its third place (root ADR 0001, rule 2). A line that names only the two files records every copy between them.',
  );
  process.exitCode = 1;
}
