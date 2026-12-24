import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runJscpd } from 'jscpd';
import { z } from 'zod';

import { TemporaryFiles } from '@zukhruf/fs';

import { declaredNames } from './declared-names.ts';

export interface CloneSide {
  name: string;
  start: number;
  end: number;
}

export interface Clone {
  first: CloneSide;
  second: CloneSide;
  tokens: number;
  /** The declarations and tests that the block spans in either file. */
  names: ReadonlySet<string>;
}

const REPORT_SIDE = z.object({
  name: z.string(),
  startLoc: z.object({ line: z.number() }),
  endLoc: z.object({ line: z.number() }),
});

const REPORT = z.object({
  duplicates: z.array(
    z.object({
      firstFile: REPORT_SIDE,
      secondFile: REPORT_SIDE,
      tokens: z.number(),
    }),
  ),
});

/**
 * The size of a helper: about 20 lines. Measured on 2026-11-09: from 50 to 75
 * tokens, 23% of the hits hold a whole helper or test, and the rest are imports
 * and arrange steps. From 100 to 150 tokens, 63% hold one. Measured on
 * 2026-12-16 over the shipped files: the 65 pairs at 100 tokens are all copies,
 * and 27% of a sample from 50 to 99 tokens are not.
 */
const MIN_TOKENS = 100;

/**
 * The test files of root ADR 0001 (`*.test.*`, `*.spec.*` and `src/testing`)
 * and every source file of a package.
 */
const SOURCE_FILES =
  '{**/{*.test.*,*.spec.*,src/testing/**},packages/**/src/**}';

/** The formats of the source files; jscpd would also read JSON, CSS and Python. */
const FORMATS = 'typescript,tsx,javascript,jsx';

/**
 * The blocks that two source files have in common, byte for byte. A block that
 * repeats in one file is the arrange step of each test, which no ledger holds.
 */
export async function blockCopies(workspace: string): Promise<Clone[]> {
  await using output = await new TemporaryFiles().directory('copy-check-');
  const run = runJscpd(
    [
      '.',
      `--pattern=${SOURCE_FILES}`,
      `--format=${FORMATS}`,
      '--mode=strict',
      '--kind=exact',
      `--min-tokens=${MIN_TOKENS}`,
      '--reporters=json',
      `--output=${output.path}`,
      // A wrong glob finds no files, and no files means no copies.
      '--fail-on-empty',
      '--silent',
    ],
    { cwd: workspace, encoding: 'utf8' },
  );
  if (run.error) throw run.error;
  if (run.status !== 0) {
    throw new Error(
      `jscpd exited with ${String(run.status)}: ${run.stdout}${run.stderr}`,
    );
  }
  const report = REPORT.parse(
    JSON.parse(await readFile(join(output.path, 'jscpd-report.json'), 'utf8')),
  );
  const texts = new Map<string, Promise<string>>();
  const spannedNames = async ({ name, start, end }: CloneSide) => {
    const text = texts.get(name) ?? readFile(join(workspace, name), 'utf8');
    texts.set(name, text);
    return declaredNames(name, await text, start, end);
  };
  const clones: Clone[] = [];
  for (const { firstFile, secondFile, tokens } of report.duplicates) {
    if (firstFile.name === secondFile.name) continue;
    const first = side(firstFile);
    const second = side(secondFile);
    clones.push({
      first,
      second,
      tokens,
      names: new Set([
        ...(await spannedNames(first)),
        ...(await spannedNames(second)),
      ]),
    });
  }
  return clones;
}

function side({
  name,
  startLoc,
  endLoc,
}: z.infer<typeof REPORT_SIDE>): CloneSide {
  return { name, start: startLoc.line, end: endLoc.line };
}
