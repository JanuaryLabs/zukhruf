import assert from 'node:assert/strict';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';

import { describe, test } from '@zukhruf/parameterized-test';

import { ErrGroup, Latch } from './index.ts';

/** Resolves when `signal` aborts. */
const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  );

interface AbortSource {
  signal: AbortSignal | undefined;
  /** Aborts the group, and resolves once it has aborted. */
  abort: (group: ErrGroup) => void | Promise<void>;
  /** Asserts how the run settles after this abort. */
  settles: (running: Promise<void>) => Promise<void>;
}

/** Each way the group aborts before a later `go` or `tryGo`. */
const abortSources: { source: string; arrange: () => AbortSource }[] = [
  {
    source: 'a failure of a work',
    arrange: () => {
      const failure = new Error('The model refused the article');
      return {
        signal: undefined,
        abort: async (group) => {
          await group.go(async () => {
            throw failure;
          });
          await afterPendingReactions();
        },
        settles: (running) =>
          assert.rejects(running, (error) => error === failure),
      };
    },
  },
  {
    source: 'stop()',
    arrange: () => ({
      signal: undefined,
      abort: (group) => group.stop(),
      settles: async (running) => {
        await running;
      },
    }),
  },
  {
    source: "the caller's cancel",
    arrange: () => {
      const controller = new AbortController();
      const reason = new Error('The request was cancelled');
      return {
        signal: controller.signal,
        abort: () => controller.abort(reason),
        settles: (running) =>
          assert.rejects(running, (error) => error === reason),
      };
    },
  },
];

describe('A failure of a work', () => {
  test('the first failure aborts the signal of the other works with that failure, and the run rejects with the same object', async () => {
    // Arrange
    const failure = new Error('The model refused the article');
    const seen: unknown[] = [];

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        await group.go(async (signal) => {
          await aborted(signal);
          seen.push(signal.reason);
        });
        await group.go(async () => {
          throw failure;
        });
      },
    );

    // Assert
    await assert.rejects(running, (error) => error === failure);
    assert.equal(seen.length, 1);
    assert.equal(seen[0], failure, 'The reason must be the failure itself');
  });

  test('the run rejects only after the works that the failure aborted have settled', async () => {
    // Arrange
    const failure = new Error('The model refused the article');
    const steps: string[] = [];

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        await group.go(async (signal) => {
          await aborted(signal);
          await afterPendingReactions();
          steps.push('flushed');
        });
        await group.go(async () => {
          throw failure;
        });
      },
    );

    // Assert
    await assert.rejects(running, (error) => error === failure);
    assert.deepEqual(
      steps,
      ['flushed'],
      'The run must not reject before the aborted work settled',
    );
  });

  test('a later failure is dropped, and the run rejects with the first', async () => {
    // Arrange
    const first = new Error('The first article failed');
    const later = new Error('A later article failed');

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        await group.go(async (signal) => {
          await aborted(signal);
          throw later;
        });
        await group.go(async () => {
          throw first;
        });
      },
    );

    // Assert
    await assert.rejects(running, (error) => error === first);
  });

  test('a failure leaves no unhandled rejection while the other works settle', async () => {
    // Arrange
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    const failure = new Error('The model refused the article');
    const release = new Latch();
    try {
      // Act
      const running = ErrGroup.run(
        { limit: 2, signal: undefined },
        async (group) => {
          await group.go(async () => {
            await release.wait();
          });
          await group.go(async () => {
            throw failure;
          });
        },
      );
      await afterPendingReactions();
      await afterPendingReactions();

      // Assert
      assert.deepEqual(unhandled, []);
      release.open();
      await assert.rejects(running, (error) => error === failure);
    } finally {
      process.off('unhandledRejection', record);
    }
  });
});

describe('A failure of the body', () => {
  void test.each(
    [
      {
        name: 'a sync throw',
        body: (failure: Error) => () => {
          throw failure;
        },
      },
      {
        name: 'an async throw',
        body: (failure: Error) => async () => {
          await afterPendingReactions();
          throw failure;
        },
      },
    ],
    ({ name, body }) =>
      test(`${name} of the body aborts the signal with it, and the run rejects with it`, async () => {
        // Arrange
        const failure = new Error('The feed is gone');
        const throwing = body(failure);
        let signal: AbortSignal | undefined;

        // Act
        const running = ErrGroup.run(
          { limit: 2, signal: undefined },
          (group) => {
            signal = group.signal;
            return throwing();
          },
        );

        // Assert
        await assert.rejects(running, (error) => error === failure);
        assert.equal(signal?.reason, failure);
      }),
  );

  test('the run rejects with the error of the body only after the works settled', async () => {
    // Arrange
    const failure = new Error('The feed is gone');
    const steps: unknown[] = [];

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        await group.go(async (signal) => {
          await aborted(signal);
          await afterPendingReactions();
          steps.push(signal.reason);
        });
        throw failure;
      },
    );

    // Assert
    await assert.rejects(running, (error) => error === failure);
    assert.equal(steps.length, 1, 'The work must settle before the run');
    assert.equal(steps[0], failure);
  });
});

describe("The caller's cancel", () => {
  test("every work sees the caller's reason, and the run waits for every work, then rejects with that reason", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('The request was cancelled');
    const steps: unknown[] = [];
    const running = ErrGroup.run(
      { limit: 2, signal: controller.signal },
      async (group) => {
        for (const article of ['a', 'b'])
          await group.go(async (signal) => {
            await aborted(signal);
            await afterPendingReactions();
            steps.push([article, signal.reason]);
          });
      },
    );
    await afterPendingReactions();

    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(running, (error) => error === reason);
    assert.deepEqual(
      steps,
      [
        ['a', reason],
        ['b', reason],
      ],
      'The run must not reject before every work settled',
    );
  });

  test("a work that throws another error after the caller's cancel is no failure, and the run rejects with the caller's reason", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('The request was cancelled');
    const later = new Error('The article failed after the cancel');
    const running = ErrGroup.run(
      { limit: 2, signal: controller.signal },
      async (group) => {
        await group.go(async (signal) => {
          await aborted(signal);
          throw later;
        });
      },
    );
    await afterPendingReactions();

    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(running, (error) => error === reason);
  });
});

describe('A go after the abort', () => {
  void test.each(abortSources, ({ source, arrange }) =>
    test(`a go after ${source} rejects with the group's reason and never starts its work, and a body that rethrows it leaves the run as ${source} settles it`, async () => {
      // Arrange
      const { signal, abort, settles } = arrange();
      const started: string[] = [];
      let reason: unknown;
      let wentOn: unknown;

      // Act
      const running = ErrGroup.run({ limit: 2, signal }, async (group) => {
        await abort(group);
        reason = group.signal.reason;
        try {
          await group.go(async () => {
            started.push('late');
          });
        } catch (error) {
          wentOn = error;
          throw error;
        }
      });

      // Assert
      await settles(running);
      assert.notEqual(reason, undefined);
      assert.equal(wentOn, reason);
      assert.deepEqual(started, [], 'No work may start after the abort');
    }),
  );

  test("a go that waits for a place when the group aborts leaves the line, rejects with the group's reason, and its work never starts", async () => {
    // Arrange
    const failure = new Error('The model refused the article');
    const release = new Latch();
    const started: string[] = [];
    let waiting: Promise<void> | undefined;
    const running = ErrGroup.run(
      { limit: 1, signal: undefined },
      async (group) => {
        await group.go(async () => {
          await release.wait();
          throw failure;
        });
        waiting = group.go(async () => {
          started.push('waiter');
        });
        await waiting;
      },
    );
    await afterPendingReactions();

    // Act
    release.open();

    // Assert
    await assert.rejects(running, (error) => error === failure);
    await assert.rejects(
      async () => waiting,
      (error) => error === failure,
    );
    assert.deepEqual(started, [], 'The waiter must not start its work');
  });

  void test.each(
    [
      {
        source: 'a throw of the body',
        arrange: () => {
          const failure = new Error('The feed is gone');
          return {
            signal: undefined,
            abort: () => {
              throw failure;
            },
            settles: (running: Promise<void>) =>
              assert.rejects(running, (error) => error === failure),
          };
        },
      },
      {
        source: 'stop()',
        arrange: () => ({
          signal: undefined,
          abort: (group: ErrGroup) => group.stop(),
          settles: async (running: Promise<void>) => {
            await running;
          },
        }),
      },
      {
        source: "the caller's cancel",
        arrange: () => {
          const controller = new AbortController();
          const reason = new Error('The request was cancelled');
          return {
            signal: controller.signal,
            abort: () => controller.abort(reason),
            settles: (running: Promise<void>) =>
              assert.rejects(running, (error) => error === reason),
          };
        },
      },
    ].flatMap((source) =>
      Array.from({ length: 8 }, (_, steps) => ({ ...source, steps })),
    ),
    ({ source, arrange, steps }) =>
      test(`a go that waits for a place never starts its work under an aborted signal when ${source} comes ${steps} steps after the place frees: it rejects with the group's reason, or its work started before the abort`, async () => {
        // Arrange
        const { signal, abort, settles } = arrange();
        // Not a Latch: its wait takes a step more, and this test counts the steps.
        const free: PromiseWithResolvers<void> = Promise.withResolvers();
        const abortedWhenStarted: boolean[] = [];
        let kept: ErrGroup | undefined;
        let outcome: Promise<unknown> | undefined;

        // Act
        const running = ErrGroup.run({ limit: 1, signal }, async (group) => {
          kept = group;
          await group.go(async () => {
            await free.promise;
          });
          outcome = group
            .go(async (workSignal) => {
              abortedWhenStarted.push(workSignal.aborted);
            })
            .then(
              () => 'started',
              (error: unknown) => error,
            );
          free.resolve();
          for (let step = 0; step < steps; step++) await Promise.resolve();
          abort(group);
        });

        // Assert
        await settles(running);
        const settled = await outcome;
        if (settled === 'started')
          assert.deepEqual(abortedWhenStarted, [false]);
        else {
          assert.ok(kept);
          assert.equal(settled, kept.signal.reason);
          assert.deepEqual(
            abortedWhenStarted,
            [],
            'The work must not start after the abort',
          );
        }
      }),
  );
});

describe('The stop', () => {
  test('stop aborts the signal with an AbortError, and the run resolves once every work settled', async () => {
    // Arrange
    const steps: unknown[] = [];

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        await group.go(async (signal) => {
          await aborted(signal);
          await afterPendingReactions();
          steps.push(signal.reason);
        });
        group.stop();
      },
    );

    // Assert
    await running;
    assert.equal(steps.length, 1, 'The run must not resolve before the work');
    assert.ok(steps[0] instanceof DOMException);
    assert.equal(steps[0].name, 'AbortError');
  });

  test("works that rethrow the group's reason after the stop are no failure, and the run resolves", async () => {
    // Arrange
    const goal = new Latch();

    // Act
    const running = ErrGroup.run(
      { limit: 3, signal: undefined },
      async (group) => {
        for (let search = 0; search < 3; search++)
          await group.go(async (signal) => {
            await aborted(signal);
            throw signal.reason;
          });
        await goal.wait();
        group.stop();
      },
    );
    goal.open();

    // Assert
    await running;
  });

  test('a stop after a failure does not hide the failure', async () => {
    // Arrange
    const failure = new Error('The model refused the article');

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        await group.go(async () => {
          throw failure;
        });
        await afterPendingReactions();
        group.stop();
      },
    );

    // Assert
    await assert.rejects(running, (error) => error === failure);
  });

  test("a stop after the caller's cancel does not hide the cancel", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('The request was cancelled');

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: controller.signal },
      async (group) => {
        controller.abort(reason);
        group.stop();
      },
    );

    // Assert
    await assert.rejects(running, (error) => error === reason);
  });
});

describe('The limit', () => {
  void test.each([0, -1, 1.5, Number.NaN, -Infinity], (limit) =>
    test(`a limit of ${limit}, which is not a positive integer or Infinity, is a RangeError, and the body never runs`, async () => {
      // Arrange
      let ran = false;

      // Act
      const running = ErrGroup.run({ limit, signal: undefined }, async () => {
        ran = true;
      });

      // Assert
      await assert.rejects(running, RangeError);
      assert.equal(ran, false);
    }),
  );

  test('at most limit works run at once, and go resolves when its work started, not when it ended', async () => {
    // Arrange
    const releases = Array.from({ length: 5 }, () => new Latch());
    let inFlight = 0;
    let peak = 0;
    const startedWhenGoResolved: boolean[] = [];

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        for (const release of releases) {
          let started = false;
          await group.go(async () => {
            started = true;
            inFlight++;
            peak = Math.max(peak, inFlight);
            await release.wait();
            inFlight--;
          });
          startedWhenGoResolved.push(started);
        }
      },
    );
    for (const release of releases) {
      await afterPendingReactions();
      release.open();
    }

    // Assert
    await running;
    assert.equal(peak, 2);
    assert.deepEqual(startedWhenGoResolved, [true, true, true, true, true]);
  });

  test('go while a place is free starts its work before go returns, and go on a full group starts its work only once a place frees', async () => {
    // Arrange
    const releases = new Map(
      ['a', 'b', 'c'].map((name) => [name, new Latch()]),
    );
    const started: string[] = [];
    const startedWhenGoReturned: boolean[] = [];

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: undefined },
      async (group) => {
        for (const [name, release] of releases) {
          const going = group.go(async () => {
            started.push(name);
            await release.wait();
          });
          startedWhenGoReturned.push(started.includes(name));
          await going;
        }
      },
    );
    await afterPendingReactions();
    const startedWhileFull = [...started];
    for (const release of releases.values()) release.open();

    // Assert
    await running;
    assert.deepEqual(startedWhenGoReturned, [true, true, false]);
    assert.deepEqual(startedWhileFull, ['a', 'b']);
    assert.deepEqual(started, ['a', 'b', 'c']);
  });

  test('a limit of Infinity starts every work without a wait', async () => {
    // Arrange
    const release = new Latch();
    let started = 0;

    // Act
    const running = ErrGroup.run(
      { limit: Infinity, signal: undefined },
      async (group) => {
        for (let search = 0; search < 100; search++)
          await group.go(async () => {
            started++;
            await release.wait();
          });
      },
    );
    await afterPendingReactions();
    const startedBeforeAnyEnd = started;
    release.open();

    // Assert
    await running;
    assert.equal(startedBeforeAnyEnd, 100);
  });
});

describe('tryGo', () => {
  test('tryGo while a place is free starts the work and gives true', async () => {
    // Arrange
    const started: string[] = [];
    let given: boolean | undefined;

    // Act
    await ErrGroup.run({ limit: 1, signal: undefined }, async (group) => {
      given = group.tryGo(async () => {
        started.push('work');
      });
    });

    // Assert
    assert.equal(given, true);
    assert.deepEqual(started, ['work']);
  });

  test('tryGo at the limit gives false and starts nothing', async () => {
    // Arrange
    const release = new Latch();
    const started: string[] = [];
    let given: boolean | undefined;

    // Act
    const running = ErrGroup.run(
      { limit: 1, signal: undefined },
      async (group) => {
        await group.go(async () => {
          await release.wait();
        });
        given = group.tryGo(async () => {
          started.push('over the limit');
        });
      },
    );
    await afterPendingReactions();
    release.open();

    // Assert
    await running;
    assert.equal(given, false);
    assert.deepEqual(started, []);
  });

  void test.each(abortSources, ({ source, arrange }) =>
    test(`tryGo after ${source} gives false and starts nothing`, async () => {
      // Arrange
      const { signal, abort, settles } = arrange();
      const started: string[] = [];
      let given: boolean | undefined;

      // Act
      const running = ErrGroup.run({ limit: 2, signal }, async (group) => {
        await abort(group);
        given = group.tryGo(async () => {
          started.push('after the abort');
        });
      });

      // Assert
      await settles(running);
      assert.equal(given, false);
      assert.deepEqual(started, []);
    }),
  );
});

describe('The end of the run', () => {
  test('the run waits for a work that a work started', async () => {
    // Arrange
    const steps: string[] = [];

    // Act
    await ErrGroup.run({ limit: 2, signal: undefined }, async (group) => {
      await group.go(async () => {
        await group.go(async () => {
          await afterPendingReactions();
          await afterPendingReactions();
          steps.push('inner');
        });
      });
    });

    // Assert
    assert.deepEqual(steps, ['inner']);
  });

  test('go and tryGo after the run settled are a bug: a plain Error, and the work never starts', async () => {
    // Arrange
    const started: string[] = [];
    let kept: ErrGroup | undefined;
    await ErrGroup.run({ limit: 2, signal: undefined }, async (group) => {
      kept = group;
    });

    assert.ok(kept);
    const group = kept;

    // Act
    const going = group.go(async () => {
      started.push('go');
    });

    // Assert
    const plainError = (error: unknown) =>
      Error.isError(error) && error.constructor === Error;
    await assert.rejects(going, plainError);
    assert.throws(
      () =>
        group.tryGo(async () => {
          started.push('tryGo');
        }),
      plainError,
    );
    assert.deepEqual(started, []);
  });

  test("a caller's signal that aborted before the call rejects the run with its reason, and the body never runs", async () => {
    // Arrange
    const reason = new Error('cancelled before the call');
    let ran = false;

    // Act
    const running = ErrGroup.run(
      { limit: 2, signal: AbortSignal.abort(reason) },
      async () => {
        ran = true;
      },
    );

    // Assert
    await assert.rejects(running, (error) => error === reason);
    assert.equal(ran, false);
  });
});

describe('map', () => {
  test('map resolves with the results in input order when the works end out of order', async () => {
    // Arrange
    const ends = { a: new Latch(), b: new Latch(), c: new Latch() };

    // Act
    const mapping = ErrGroup.map(
      ['a', 'b', 'c'] as const,
      { limit: 3, signal: undefined },
      async (item) => {
        await ends[item].wait();
        return item.toUpperCase();
      },
    );
    for (const item of ['c', 'a', 'b'] as const) {
      await afterPendingReactions();
      ends[item].open();
    }

    // Assert
    assert.deepEqual(await mapping, ['A', 'B', 'C']);
  });

  test('map reads the next item of an async iterable only when a place is free', async () => {
    // Arrange
    const release = new Latch();
    let read = 0;
    async function* feed() {
      for (let article = 0; article < 5; article++) {
        read++;
        yield article;
      }
    }

    // Act
    const mapping = ErrGroup.map(
      feed(),
      { limit: 2, signal: undefined },
      async (article) => {
        await release.wait();
        return article;
      },
    );
    await afterPendingReactions();
    const readWhileFull = read;
    release.open();

    // Assert
    assert.deepEqual(await mapping, [0, 1, 2, 3, 4]);
    assert.equal(readWhileFull, 2, 'A full group must not read ahead');
  });

  test('map rejects with the first failure, starts no later item, and closes the source', async () => {
    // Arrange
    const failure = new Error('The model refused the article');
    const started: number[] = [];
    let closed = false;
    function* feed() {
      try {
        for (let article = 0; article < 1_000; article++) yield article;
      } finally {
        closed = true;
      }
    }

    // Act
    const mapping = ErrGroup.map(
      feed(),
      { limit: 2, signal: undefined },
      async (article, signal) => {
        started.push(article);
        if (article === 1) throw failure;
        await aborted(signal);
        throw signal.reason;
      },
    );

    // Assert
    await assert.rejects(mapping, (error) => error === failure);
    assert.deepEqual(started, [0, 1]);
    assert.equal(closed, true, 'The source must be closed');
  });

  test("on the caller's cancel, map waits for every work, then rejects with the caller's reason", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('The request was cancelled');
    const settled: number[] = [];
    const mapping = ErrGroup.map(
      [0, 1],
      { limit: 2, signal: controller.signal },
      async (article, signal) => {
        await aborted(signal);
        await afterPendingReactions();
        settled.push(article);
        return article;
      },
    );
    await afterPendingReactions();

    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(mapping, (error) => error === reason);
    assert.deepEqual(settled, [0, 1]);
  });
});
