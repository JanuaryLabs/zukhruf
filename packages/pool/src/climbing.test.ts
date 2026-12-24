import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { Gradient, HillClimbing, type Sizing } from './index.ts';

// The milliseconds a job takes that starts at `now` while `workers` run.
type Work = (workers: number, now: number) => number;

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
 * sample. Each of `clients` keeps one job in flight, so a job waits at an
 * end only while there are more clients than jobs in flight. A job measures
 * only if it started after the last resize and a job waited at its end, as
 * the pool's slots tell, and a worker starts ready at once. A copy of the closed
 * load in pool.test.ts (docs/copied-code.md).
 */
class Model {
  readonly sizing: Sizing;
  work: Work;
  clients = 16;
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
    const next = this.#jobs[slot];
    assert.ok(next);
    const { started, finished } = next;
    const waited = this.clients > this.#jobs.filter(Boolean).length;
    this.#jobs[slot] = undefined;
    this.now = finished;
    this.sizing.record({
      started,
      finished,
      measurable: started >= this.#steady && waited,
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
      if (!this.#jobs[slot] && this.#jobs.filter(Boolean).length < this.clients)
        this.#jobs[slot] = {
          started: this.now,
          finished: this.now + this.work(this.#current, this.now),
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

  void test.each(
    [
      { Learning: HillClimbing, units: 3, own: 0 },
      { Learning: Gradient, units: 2, own: 10 },
    ],
    ({ Learning, units, own }) =>
      test(`a ${Learning.name} owner under steady work starts a worker to try less and less often`, () => {
        const model = new Model(
          new Learning({ memoryPerWorker: 1, computer }),
          shared(units, own),
        );
        const size = settle(model);
        const settled = model.now;

        // Each worker that a step tries warms up for nothing: a step back to
        // back would start one about every 12 seconds. A step with one more
        // keeps one more worker, and lets it go when the step ends.
        const tried: { born: number; died?: number }[] = [];
        let least = size;
        model.until(() => {
          const { kept } = model.sizing;
          const last = tried.at(-1);
          if (kept > size && (last === undefined || last.died !== undefined))
            tried.push({ born: model.now });
          else if (kept <= size && last && last.died === undefined)
            last.died = model.now;
          least = Math.min(least, kept);
          return model.now - settled >= 60_000;
        }, 61_000);

        const now = model.now;
        assert.ok(
          tried.length <= 2,
          `the sizing started ${tried.length} workers to try`,
        );
        // A step that does not pay lets the worker it tried go when the step
        // ends, about two windows after it started the worker.
        for (const { born, died } of tried) {
          if (now - born < 10_000) continue;
          const lived = (died ?? now) - born;
          assert.ok(
            lived < 10_000,
            `a worker that a step tried lived ${Math.round(lived)} ms`,
          );
        }
        assert.equal(
          least,
          size,
          'a step let go a worker that the sizing settled on',
        );
        // Each step returns to the size it settled on.
        model.until(() => model.sizing.current === size, 120_000);
      }),
  );

  void test.each(
    [
      { Learning: HillClimbing, units: 3, own: 0 },
      { Learning: Gradient, units: 2, own: 10 },
    ],
    ({ Learning, units, own }) =>
      test(`a ${Learning.name} owner takes no step while no job waits`, () => {
        const model = new Model(
          new Learning({ memoryPerWorker: 1, computer }),
          shared(units, own),
        );
        const size = settle(model);

        // One job at a time: no job waits, so no window says how many pay.
        model.clients = 1;
        model.work = () => 50;
        const quiet = model.now;
        let most = size;
        let least = size;
        model.until(() => {
          most = Math.max(most, model.sizing.kept);
          least = Math.min(least, model.sizing.kept);
          return model.now - quiet >= 30_000;
        }, 31_000);

        assert.equal(most, size, 'a step started a worker');
        assert.equal(least, size, 'a step let a worker go');
      }),
  );

  void test.each(
    [
      { Learning: HillClimbing, units: 3, own: 0 },
      { Learning: Gradient, units: 2, own: 10 },
    ],
    ({ Learning, units, own }) =>
      test(`a ${Learning.name} owner runs fewer workers when the memory they need is no longer free`, () => {
        // Free memory for eight workers, until other processes take it.
        const memoryPerWorker = 2 ** 30;
        let free = 8 * memoryPerWorker;
        const model = new Model(
          new Learning({
            memoryPerWorker,
            computer: {
              availableParallelism: () => 4,
              availableMemory: () => free,
            },
          }),
          shared(units, own),
        );
        const size = settle(model);
        assert.ok(size > 2, `the sizing settled at ${size}`);

        // Other processes take the memory: two workers still find theirs free.
        free = 2.5 * memoryPerWorker;

        model.until(
          () => model.sizing.kept === 2 && model.sizing.current <= 2,
          60_000,
        );
      }),
  );

  void test.each([HillClimbing, Gradient], (Learning) =>
    test(`a ${Learning.name} owner never runs more workers than the computer affords, also when more would pay`, () => {
      // Free memory for three and a half workers, and eight units: every
      // worker up to eight adds as much as the one before.
      const memoryPerWorker = 2 ** 30;
      const model = new Model(
        new Learning({
          memoryPerWorker,
          computer: {
            availableParallelism: () => 4,
            availableMemory: () => 3.5 * memoryPerWorker,
          },
        }),
        shared(8, 0),
      );
      let most = model.sizing.kept;
      const watch = () => {
        most = Math.max(most, model.sizing.kept);
        return true;
      };
      model.until(() => watch() && model.sizing.current === 3, 60_000);

      // Steps keep trying sizes while the work runs.
      const reached = model.now;
      model.until(() => watch() && model.now - reached >= 40_000, 41_000);

      assert.equal(most, 3);
    }),
  );

  test('a hill-climbing owner keeps one more worker that pays in a later step, also while the work gets slower across that step', () => {
    // Eight units: each worker up to four adds a third of the jobs of three.
    // A job takes a third longer each two seconds, as photos follow stickers
    // (ADR 0002): a step that tries four workers measures the jobs of three
    // faster before it and slower after it.
    const model = new Model(
      new HillClimbing({ memoryPerWorker: 1, computer }),
      (_workers, now) => 50 * (4 / 3) ** (now / 2_000),
    );

    // The first step keeps a third worker, and the next step at once tries a
    // fourth.
    model.until(() => model.sizing.kept >= 4, 60_000);

    // The step measures three again after it tried four, and decides.
    const tried = model.now;
    let kept = true;
    model.until(() => {
      kept &&= model.sizing.kept >= 4;
      return model.now - tried >= 8_000;
    }, 60_000);
    assert.ok(kept, 'the sizing let go a fourth worker that paid');
  });

  test('a Gradient owner measures the time of a job with two workers again, so it shrinks when the work gets heavier for every size', () => {
    // Four units and 10 ms of the job's own: a job takes 60 ms with up to four
    // workers, so the sizing grows to the four that the memory affords.
    const memoryPerWorker = 2 ** 30;
    const model = new Model(
      new Gradient({
        memoryPerWorker,
        computer: {
          availableParallelism: () => 4,
          availableMemory: () => 4.5 * memoryPerWorker,
        },
      }),
      shared(4, 10),
    );
    model.until(() => model.sizing.current === 4, 60_000);

    // Two units: a job takes 75 ms with three workers and 100 ms with four,
    // 1.67 times its 60 ms with two. Only a window at two workers shows it,
    // because the time with two that the sizing measured before is stale.
    model.work = shared(2, 10);

    model.until(() => model.sizing.kept < 4, 120_000);
  });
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
