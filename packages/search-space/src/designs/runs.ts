import type { Configuration, Factors } from '../space.ts';
import type { Random } from './sample.ts';

/** How `runs` orders a design (ADR 0010). */
export type RunsOptions = {
  /** A seeded source that shuffles each replicate of each block; `false` keeps the design's standard order. */
  randomize: Random | false;
  /** The whole design again, shuffled on its own; a whole number of at least 1, 1 by default. */
  replicates?: number;
  /** Each run measured again at once, back to back; a whole number of at least 1, 1 by default. */
  repeats?: number;
  /** Complete blocks, such as machines or days, in run order; each block runs every configuration. One block named `'all'` by default. */
  blocks?: readonly [string, ...string[]];
};

/** One run to carry out: a configuration and its place in the experiment (ADR 0010). */
export type Run<F extends Factors> = {
  configuration: Configuration<F>;
  /** 0-based position in the run list. */
  order: number;
  /** 0-based position of the configuration in the design's output. */
  standardOrder: number;
  /** 0-based. */
  replicate: number;
  /** 0-based. */
  repeat: number;
  block: string;
};

const wholeAtLeastOne = (name: string, value: number) => {
  if (!Number.isInteger(value) || value < 1)
    throw new RangeError(
      `${name} is a whole number of at least 1, not ${value}.`,
    );
};

// Copied from shuffle in sample.ts (strike 2, the same Fisher-Yates); mirror every fix in both.
function shuffle<T>(items: T[], random: Random): void {
  for (let last = items.length - 1; last >= 1; last--) {
    const [other] = random.integers(0, last + 1, 1);
    [items[last], items[other!]] = [items[other!]!, items[last]!];
  }
}

/** The runs of a design: each block in turn, each replicate shuffled on its own inside it, each run repeated back to back. */
export function runs<F extends Factors>(
  configurations: readonly Configuration<F>[],
  options: RunsOptions,
): Run<F>[] {
  const { randomize, replicates = 1, repeats = 1, blocks = ['all'] } = options;
  wholeAtLeastOne('replicates', replicates);
  wholeAtLeastOne('repeats', repeats);
  const duplicate = blocks.find(
    (name, index) => blocks.indexOf(name) !== index,
  );
  if (duplicate !== undefined)
    throw new RangeError(
      `The block name '${duplicate}' is used twice; each block needs its own name.`,
    );
  const list: Run<F>[] = [];
  for (const block of blocks)
    for (let replicate = 0; replicate < replicates; replicate++) {
      const standardOrders = configurations.map((_, index) => index);
      if (randomize) shuffle(standardOrders, randomize);
      for (const standardOrder of standardOrders)
        for (let repeat = 0; repeat < repeats; repeat++)
          list.push({
            configuration: configurations[standardOrder]!,
            order: list.length,
            standardOrder,
            replicate,
            repeat,
            block,
          });
    }
  return list;
}
