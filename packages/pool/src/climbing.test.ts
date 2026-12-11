import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { Gradient, HillClimbing, type Sizing } from './index.ts';

// The milliseconds a job takes while `workers` run.
type Work = (workers: number) => number;

// The jobs share an engine of a few units, as Vision workers share the Neural
// Engine: a job holds a unit for 50 ms after its own part, and a job past the
// units waits for one. With c workers a job takes max(own + 50, c × 50 / units).
function shared(units: number, own: number): Work {
  return (workers) => Math.max(own + 50, (workers * 50) / units);
}

// An engine that thrashes: a job holds it 30·c² ms while c jobs share it.
function thrashing(own: number): Work {
  return (workers) => own + 30 * workers ** 2;
}

// Four CPUs, and memory for many more workers.
const computer = {
  availableParallelism: () => 4,
  availableMemory: () => 2 ** 40,
};

/**
 * A pool's workers as a sizing sees them, on a time of their own: as many
 * workers as the sizing's `current` run jobs back to back, each job takes
 * what `work` gives for that many workers, and the end of each job is a
 * sample. A closed load of more clients than workers keeps a job waiting at
 * each end. A job measures only if it started after the last resize, as the
 * pool's slots tell, and a worker starts ready at once. A copy of the closed
 * load in pool.test.ts (docs/copied-code.md).
 */
class Model {
  readonly sizing: Sizing;
  work: Work;
  now = 0;
  #current: number;
  #steady = 0;
  // The job of each worker that runs one, by slot.
  readonly #jobs: ({ started: number; finished: number } | undefined)[] = [];

  constructor(sizing: Sizing, work: Work) {
    this.sizing = sizing;
    this.work = work;
    this.#current = sizing.current;
    this.#fill();
  }

  /**
   * Ends job after job until `holds`, asked after each, returns true. Fails
   * once more than `within` milliseconds passed.
   */
  until(holds: () => boolean, within: number): void {
    const end = this.now + within;
    while (!holds())
      assert.ok(this.#next() <= end, `nothing held within ${within} ms`);
  }

  #next(): number {
    let slot = 0;
    for (const [index, job] of this.#jobs.entries())
      if (job && job.finished < (this.#jobs[slot]?.finished ?? Infinity))
        slot = index;
    const { started, finished } = this.#jobs[slot]!;
    this.#jobs[slot] = undefined;
    this.now = finished;
    this.sizing.record({
      started,
      finished,
      measurable: started >= this.#steady,
    });
    if (this.sizing.current !== this.#current) {
      this.#current = this.sizing.current;
      this.#steady = this.now;
    }
    this.#fill();
    return this.now;
  }

  #fill(): void {
    for (let slot = 0; slot < this.#current; slot++)
      this.#jobs[slot] ??= {
        started: this.now,
        finished: this.now + this.work(this.#current),
      };
  }
}

/** Runs until the sizing keeps one worker fewer, after the step that tried it: it settled. */
function settle(model: Model): number {
  let kept = model.sizing.kept;
  model.until(() => {
    const dropped = model.sizing.kept < kept;
    kept = model.sizing.kept;
    return dropped;
  }, 120_000);
  return kept;
}

/**
 * Runs until a step tries one more worker than `size`, then 15 seconds more:
 * whether the sizing kept that worker all along.
 */
function keepsOneMore(model: Model, size: number): boolean {
  model.until(() => model.sizing.current > size, 120_000);
  const tried = model.now;
  let kept = true;
  model.until(() => {
    kept &&= model.sizing.kept > size;
    return model.now - tried >= 15_000;
  }, 16_000);
  return kept;
}

// Each claim runs on the sizing alone, fed by a model of the work, as the
// .NET thread pool's HillClimbing.Update takes only the samples of a window:
// many steps of the sizing take no real time. The real path, which proves the
// pool starts, keeps and closes workers by the sizing, has its own test in
// pool-workers.test.ts. Each sizing settles at three of four workers:
// HillClimbing on three units, where a fourth worker adds no jobs a second;
// Gradient on two units and 10 ms of the job's own, where a job takes 60 ms
// with two workers, 75 ms (1.25 times) with three and 100 ms (1.67 times)
// with four.
void describe('a sizing that keeps learning', () => {
  void test.each(
    [
      { Learning: HillClimbing, units: 3, own: 0 },
      { Learning: Gradient, units: 2, own: 10 },
    ],
    ({ Learning, units, own }) =>
      test(`a ${Learning.name} owner that settled grows again when the work changes so that one more worker pays`, () => {
        const model = new Model(
          new Learning({ memoryPerWorker: 1, computer }),
          shared(units, own),
        );
        const size = settle(model);

        // Four units: a fourth worker pays for both sizings.
        model.work = shared(4, own);

        assert.ok(
          keepsOneMore(model, size),
          'the sizing kept the worker that paid',
        );
      }),
  );

  void test.each(
    [
      { Learning: HillClimbing, units: 3, own: 0 },
      { Learning: Gradient, units: 2, own: 10 },
    ],
    ({ Learning, units, own }) =>
      test(`a ${Learning.name} owner shrinks only after fewer workers did as well in two steps in a row`, () => {
        const model = new Model(
          new Learning({ memoryPerWorker: 1, computer }),
          shared(units, own),
        );
        const size = settle(model);

        // Fewer workers do as well for both sizings.
        model.work = thrashing(own);

        // A step with fewer runs fewer workers for a window and keeps the
        // others. A step with one more runs one more, so the steps with
        // fewer after it were in a row.
        let steps = 0;
        let fewer = false;
        model.until(() => {
          const { current, kept } = model.sizing;
          if (current > size) steps = 0;
          else if (current < size && kept === size) fewer = true;
          else if (fewer) {
            steps++;
            fewer = false;
          }
          return kept < size;
        }, 120_000);
        assert.equal(steps, 2, `the sizing shrank after ${steps} such steps`);

        // The work gets light again: the size the sizing left pays again.
        model.work = shared(units, own);

        assert.ok(
          keepsOneMore(model, model.sizing.kept),
          'the sizing kept the worker that paid',
        );
      }),
  );
});

// Six sizings of six processes, under the same work from the same moment.
void describe('sizings of six processes', () => {
  void test.each(
    [
      { Learning: HillClimbing, units: 3, own: 0 },
      { Learning: Gradient, units: 2, own: 10 },
    ],
    ({ Learning, units, own }) =>
      test(`${Learning.name} owners under the same work do not try one more worker at the same moments`, () => {
        const delays = Array.from({ length: 6 }, () => {
          const model = new Model(
            new Learning({ memoryPerWorker: 1, computer }),
            shared(units, own),
          );
          const size = settle(model);
          const settled = model.now;
          model.until(() => model.sizing.current > size, 120_000);
          return model.now - settled;
        });

        // Sizings that probe in step measure each other's probes, as .NET
        // randomizes its hill climbing for other processes that run it.
        // Sizings with no jitter try one more worker the same time after
        // they settle.
        const spread = Math.max(...delays) - Math.min(...delays);
        assert.ok(
          spread >= 100,
          `the sizings tried one more worker ${delays.join(', ')} ms after they settled`,
        );
      }),
  );
});
