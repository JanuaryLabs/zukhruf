import { RatioOfSums } from '../aggregation/ratio-of-sums.ts';
import type { Ratio } from '../aggregation/ratio.ts';
import type { Scorecard } from './scorecard.ts';
import { TestEpochs } from './test-epochs.ts';

// The tests of each experiment, in the order of their first add.
// PairedComparison of this package reads them through experimentTests; the
// package does not export it.
const testsOfExperiment = new WeakMap<Experiment, Map<string, TestEpochs>>();
const testsOf = (experiment: Experiment) =>
  testsOfExperiment.getOrInsertComputed(experiment, () => new Map());

// The scorecards of one model on many tests. A second add of a test id is
// one more epoch of that test.
export class Experiment {
  add(
    testId: string,
    scorecard: Pick<Scorecard, 'ratios'>,
    weight: number,
  ): void {
    const test = testsOf(this).getOrInsertComputed(
      testId,
      () => new TestEpochs(weight),
    );
    if (test.weight !== weight)
      throw new RangeError(
        `Test "${testId}" has the weight ${test.weight}, not ${weight}: the weight belongs to the case`,
      );
    test.add(scorecard);
  }

  // The value of one name over the experiment: the ratio of sums of each test's
  // unit (testUnit), the statistic that Bootstrap resamples (ADR 0010), so
  // an interval of the name belongs to this number. It equals Totals of all
  // the scorecards only when each test has the same number of epochs.
  total(name: string): RatioOfSums {
    return RatioOfSums.of(experimentUnits(this, name));
  }
}

export function experimentTests(
  experiment: Experiment,
): ReadonlyMap<string, TestEpochs> {
  return testsOf(experiment);
}

// The unit of one test for a name (ADR 0010): the mean of its epochs times the
// weight of its case. Experiment#total, Bootstrap and PairedComparison of this
// package add these units; the package does not export it.
export function testUnit(test: TestEpochs, name: string): Ratio {
  return test.mean(name).times(test.weight);
}

// The unit of each test of an experiment for a name, in the order of their
// first add. A name that no test of an experiment with tests gives throws, as
// Totals.get does. Experiment#total and Bootstrap read them; the package does
// not export it.
export function experimentUnits(experiment: Experiment, name: string): Ratio[] {
  const tests = testsOf(experiment);
  if (tests.size > 0 && !tests.values().some((test) => test.gives(name)))
    throw new Error(
      `No scorecard of the experiment gave a ratio named "${name}"`,
    );
  return tests
    .values()
    .map((test) => testUnit(test, name))
    .toArray();
}

// The tests of two experiments, paired by test id in the order of the
// baseline's first adds. The pairing refuses a test id that one experiment does
// not have, and a test whose weight is not the same in the two experiments. The
// subject names what needs the pairing, such as a paired comparison or a run
// pair. PairedComparison and RunPair of this package pair through it; the
// package does not export it.
export function pairTests(
  baseline: Experiment,
  change: Experiment,
  subject: string,
): { id: string; baseline: TestEpochs; change: TestEpochs }[] {
  const baselineTests = testsOf(baseline);
  const changeTests = testsOf(change);
  const unpaired = [...baselineTests.keys(), ...changeTests.keys()].filter(
    (id) => !(baselineTests.has(id) && changeTests.has(id)),
  );
  if (unpaired.length > 0)
    throw new RangeError(
      `${subject} needs the same test ids in the baseline and the change. Not in both: ${unpaired.join(', ')}`,
    );
  const joined = [...baselineTests].flatMap(([id, test]) => {
    const changeTest = changeTests.get(id);
    return changeTest === undefined
      ? []
      : [{ id, baseline: test, change: changeTest }];
  });
  const reweighted = joined.filter(
    (test) => test.baseline.weight !== test.change.weight,
  );
  if (reweighted.length > 0)
    throw new RangeError(
      `A test has the same weight in the baseline and the change. Other weights: ${reweighted
        .map(
          (test) =>
            `${test.id} (${test.baseline.weight} and ${test.change.weight})`,
        )
        .join(', ')}`,
    );
  return joined;
}
