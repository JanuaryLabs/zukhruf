import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as drain } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

// A backend is written against the package's public entry, as an outside author would.
import { type Clock, delay } from '@zukhruf/async';
import { describe, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';

import { LeaderElection, LeaseLostError, TermWarning } from './index.ts';

interface Script {
  /** What each try answers, in order: an epoch, `busy`, or an error. The last answer repeats. */
  tries?: Array<bigint | 'busy' | Error>;
  /** Runs inside each try, before it answers. */
  duringTry?: () => void;
  /** The attempt whose watch reports a loss before it returns. */
  lostAtOnce?: number;
  /** Aborting it reports a loss to the term that is watched then. */
  lose?: AbortSignal;
  /** Collects each watch's `lose`, so a test can call one late. */
  losers?: Array<(reason: Error) => void>;
  /** Thrown by each watch: the backend could not start to watch its claim. */
  watchFails?: Error;
  /** Thrown by each watch's disposer: the backend could not stop watching its claim. */
  unwatchFails?: Error;
  recordFails?: Error;
  /** Runs inside `release`, before it answers. */
  duringRelease?: () => Promise<void>;
  /** Runs inside `close`, before it answers. */
  duringClose?: () => Promise<void>;
  releaseFails?: Error;
  closeFails?: Error;
}

/**
 * A backend whose claim is the number of its attempt. It has no push, so it
 * polls in its own wait for a change, every `interval`. It records each step
 * it is asked for, so a test reads what the campaign and the term did.
 */
class ScriptedElection extends LeaderElection<number> {
  readonly steps: string[] = [];
  readonly #script: Script;
  readonly #interval: number;
  #attempts = 0;
  #tries = 0;

  constructor(clock: Clock, script: Script, interval = 1) {
    super('scripted', clock);
    this.#script = script;
    this.#interval = interval;
  }

  protected async open(): Promise<number> {
    this.#attempts += 1;
    this.steps.push(`open ${this.#attempts}`);
    return this.#attempts;
  }

  protected async tryClaim(
    claim: number,
  ): Promise<{ epoch: bigint; afterCleanShutdown: boolean } | undefined> {
    this.steps.push(`try ${claim}`);
    const answers = this.#script.tries ?? [1n];
    const answer = answers[Math.min(this.#tries, answers.length - 1)];
    this.#tries += 1;
    this.#script.duringTry?.();
    if (Error.isError(answer)) throw answer;
    if (answer === 'busy' || answer === undefined) return undefined;
    return { epoch: answer, afterCleanShutdown: false };
  }

  protected waitForChange(_claim: number, signal: AbortSignal): Promise<void> {
    return delay(this.#interval, { clock: this.clock, signal });
  }

  protected watch(claim: number, lose: (reason: Error) => void): Disposable {
    this.steps.push(`watch ${claim}`);
    if (this.#script.watchFails) throw this.#script.watchFails;
    this.#script.losers?.push(lose);
    const expire = () =>
      lose(new Error(`The lease of attempt ${claim} expired`));
    this.#script.lose?.addEventListener('abort', expire, { once: true });
    if (this.#script.lostAtOnce === claim) expire();
    return {
      [Symbol.dispose]: () => {
        this.#script.lose?.removeEventListener('abort', expire);
        this.steps.push(`unwatch ${claim}`);
        if (this.#script.unwatchFails) throw this.#script.unwatchFails;
      },
    };
  }

  protected async recordCleanShutdown(
    claim: number,
    epoch: bigint,
  ): Promise<void> {
    this.steps.push(`record ${claim} at ${epoch}`);
    if (this.#script.recordFails) throw this.#script.recordFails;
  }

  protected async release(claim: number): Promise<void> {
    this.steps.push(`release ${claim}`);
    await this.#script.duringRelease?.();
    if (this.#script.releaseFails) throw this.#script.releaseFails;
  }

  protected async close(claim: number): Promise<void> {
    this.steps.push(`close ${claim}`);
    await this.#script.duringClose?.();
    if (this.#script.closeFails) throw this.#script.closeFails;
  }
}

/** Settles like `running`, but never rejects, so the rejection handler is attached in the step that starts it. */
const settle = <T>(running: Promise<T>) =>
  running.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

const hearers = new AsyncLocalStorage<object>();

// The process 'warning' events whose process.emitWarning ran in the scope,
// or in a callback or promise started in it. The tests of a file run at the
// same time (ADR 0026 of @zukhruf/nx), so the process's warnings also hold
// those of the tests beside it, and a replaced process.emitWarning would take
// theirs; process.emitWarning delivers on a nextTick armed in the context of
// its caller, so the context names the emitter. A copy: docs/copied-code.md.
const WarningsHeardHere = {
  async run<T>(
    listener: (warning: Error) => void,
    scope: () => Promise<T>,
  ): Promise<T> {
    const here = {};
    const heard = (warning: Error) => {
      if (hearers.getStore() === here) listener(warning);
    };
    process.on('warning', heard);
    try {
      return await hearers.run(here, scope);
    } finally {
      process.off('warning', heard);
    }
  },
};

describe('A term that its backend takes away', () => {
  test('a lost term aborts its signal with LeaseLostError, stops watching, and frees its claim without giving it up', async () => {
    // Arrange
    const lease = new AbortController();
    const election = new ScriptedElection(globalThis, { lose: lease.signal });
    const term = await election.campaign();
    assert.ok(term);

    // Act: the backend reports that the lease expired.
    lease.abort();
    await term.resign();

    // Assert
    assert.ok(term.signal.aborted);
    assert.ok(term.signal.reason instanceof LeaseLostError);
    assert.equal(term.signal.reason.subject, 'leadership');
    assert.match(
      String(term.signal.reason.cause),
      /lease of attempt 1 expired/,
    );
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'watch 1',
      'unwatch 1',
      'close 1',
    ]);
  });

  test('a resign after a loss resolves, gives nothing up, and frees the claim once; a failure to free it is a TermWarning with its code, the election and the epoch, and the failure as its cause', async (t) => {
    // Arrange: freeing the claim fails, as a dead connection to a backend can.
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === 'TermWarning') warnings.push(warning);
    };
    await WarningsHeardHere.run(onWarning, async () => {
      const freeing = new Error('The connection to the backend is gone');
      const lease = new AbortController();
      const election = new ScriptedElection(globalThis, {
        lose: lease.signal,
        closeFails: freeing,
      });
      const term = await election.campaign();
      assert.ok(term);
      lease.abort();

      // Act
      const first = await settle(term.resign());
      const second = await settle(term.resign());

      // Assert
      assert.deepEqual(first, { value: undefined });
      assert.deepEqual(second, { value: undefined });
      assert.deepEqual(
        election.steps.filter((step) => /release|close/.test(step)),
        ['close 1'],
      );
      await waitFor(() => assert.equal(warnings.length, 1), {
        signal: t.signal,
      });
      const [warning] = warnings;
      assert.ok(warning instanceof TermWarning);
      assert.deepEqual(
        Object.assign({}, warning, { message: warning.message }),
        {
          name: 'TermWarning',
          code: 'ZUKHRUF_ELECTION_TERM_FREE_FAILED',
          detail: `election: scripted\nepoch: ${term.epoch}`,
          message:
            'The lost term failed to stop watching its claim or to free it, and it ends anyway: The connection to the backend is gone',
        },
      );
      assert.equal(warning.cause, freeing);
    });
  });

  test('a lost term whose watch fails to stop still ends: each resign resolves, gives nothing up, and frees the claim once; the watch’s failure is a process warning', async () => {
    // Arrange: stopping the watch fails, as a backend whose watcher already broke can.
    const warnings: Error[] = [];
    await WarningsHeardHere.run(
      (warning) => warnings.push(warning),
      async () => {
        const unwatching = new Error('The watcher of the claim already broke');
        const lease = new AbortController();
        const election = new ScriptedElection(globalThis, {
          lose: lease.signal,
          unwatchFails: unwatching,
        });
        const term = await election.campaign();
        assert.ok(term);
        lease.abort();

        // Act
        const first = await settle(term.resign());
        const second = await settle(term.resign());
        // process.emitWarning delivers on the next tick.
        await drain();

        // Assert
        assert.deepEqual(first, { value: undefined });
        assert.deepEqual(second, { value: undefined });
        assert.deepEqual(
          election.steps.filter((step) => /unwatch|release|close/.test(step)),
          ['unwatch 1', 'close 1'],
        );
        assert.deepEqual(
          warnings.map((warning) =>
            Object.assign({}, warning, { cause: warning.cause }),
          ),
          [
            {
              name: 'TermWarning',
              code: 'ZUKHRUF_ELECTION_TERM_FREE_FAILED',
              detail: `election: scripted\nepoch: ${term.epoch}`,
              cause: unwatching,
            },
          ],
        );
      },
    );
  });

  test('a lost term whose watch fails to stop and whose claim fails to free still ends, and its one warning is a TermWarning whose cause is a SuppressedError of the close’s failure over the watch’s', async () => {
    // Arrange: both steps fail, as they can when the connection to the backend is gone.
    const warnings: Error[] = [];
    await WarningsHeardHere.run(
      (warning) => warnings.push(warning),
      async () => {
        const unwatching = new Error('The watcher of the claim already broke');
        const freeing = new Error('The connection to the backend is gone');
        const lease = new AbortController();
        const election = new ScriptedElection(globalThis, {
          lose: lease.signal,
          unwatchFails: unwatching,
          closeFails: freeing,
        });
        const term = await election.campaign();
        assert.ok(term);
        lease.abort();

        // Act
        const resigned = await settle(term.resign());
        // process.emitWarning delivers on the next tick.
        await drain();

        // Assert
        assert.deepEqual(resigned, { value: undefined });
        assert.deepEqual(
          election.steps.filter((step) => /unwatch|release|close/.test(step)),
          ['unwatch 1', 'close 1'],
        );
        assert.equal(warnings.length, 1);
        const [warning] = warnings;
        assert.ok(Error.isError(warning));
        assert.equal(warning.name, 'TermWarning');
        assert.ok(warning.cause instanceof SuppressedError);
        assert.equal(warning.cause.error, freeing);
        assert.equal(warning.cause.suppressed, unwatching);
      },
    );
  });

  test('a lost term whose watch fails to stop and whose claim fails to free with one error still ends, and its one warning is a TermWarning whose cause is that error', async () => {
    // Arrange: a backend whose connection is gone fails both steps with one error.
    const warnings: Error[] = [];
    await WarningsHeardHere.run(
      (warning) => warnings.push(warning),
      async () => {
        const failure = new Error('The connection to the backend is gone');
        const lease = new AbortController();
        const election = new ScriptedElection(globalThis, {
          lose: lease.signal,
          unwatchFails: failure,
          closeFails: failure,
        });
        const term = await election.campaign();
        assert.ok(term);
        lease.abort();

        // Act
        const resigned = await settle(term.resign());
        // process.emitWarning delivers on the next tick.
        await drain();

        // Assert
        assert.deepEqual(resigned, { value: undefined });
        assert.equal(warnings.length, 1);
        const [warning] = warnings;
        assert.ok(warning instanceof TermWarning);
        assert.equal(warning.cause, failure);
      },
    );
  });

  void test.each(
    [
      [
        'another error',
        'The watcher of the claim already broke',
        'The connection to the backend is gone',
      ],
      [
        'another error with the same message',
        'The connection to the backend is gone',
        'The connection to the backend is gone',
      ],
    ] as const,
    ([name, unwatchMessage, closeMessage]) =>
      test(`a lost term whose watch fails to stop, and whose claim fails to free with ${name}, warns once with a SuppressedError of the close’s failure over the watch’s that says both failed`, async () => {
        // Arrange
        const warnings: Error[] = [];
        await WarningsHeardHere.run(
          (warning) => warnings.push(warning),
          async () => {
            const unwatching = new Error(unwatchMessage);
            const freeing = new Error(closeMessage);
            const lease = new AbortController();
            const election = new ScriptedElection(globalThis, {
              lose: lease.signal,
              unwatchFails: unwatching,
              closeFails: freeing,
            });
            const term = await election.campaign();
            assert.ok(term);
            lease.abort();

            // Act
            const resigned = await settle(term.resign());
            // process.emitWarning delivers on the next tick.
            await drain();

            // Assert
            assert.deepEqual(resigned, { value: undefined });
            assert.equal(warnings.length, 1);
            const [warning] = warnings;
            assert.ok(warning instanceof TermWarning);
            assert.ok(warning.cause instanceof SuppressedError);
            assert.equal(warning.cause.error, freeing);
            assert.equal(warning.cause.suppressed, unwatching);
            assert.equal(
              warning.cause.message,
              'The lost term failed to stop watching its claim, and failed to free it.',
            );
          },
        );
      }),
  );

  test('a loss that comes while the term resigns changes nothing: the signal stays quiet, and the claim is given up and freed once', async () => {
    // Arrange: the backend reports a loss while the release is on its way.
    const losers: Array<(reason: Error) => void> = [];
    const election = new ScriptedElection(globalThis, {
      losers,
      duringRelease: async () => losers[0]?.(new Error('A late expiry')),
    });
    const term = await election.campaign();
    assert.ok(term);

    // Act
    await term.resign();

    // Assert
    assert.equal(term.signal.aborted, false);
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'watch 1',
      'unwatch 1',
      'release 1',
      'close 1',
    ]);
  });

  test('a loss before the term begins ends that attempt without giving it up, and the campaign wins with a new attempt that a late loss cannot touch', async () => {
    // Arrange: the first won claim is lost while it starts to be watched.
    const losers: Array<(reason: Error) => void> = [];
    const election = new ScriptedElection(globalThis, {
      lostAtOnce: 1,
      losers,
    });

    // Act
    const term = await election.campaign();
    assert.ok(term);
    // The first attempt's backend reports its loss again, after its attempt ended.
    losers[0]?.(new Error('A late report'));
    await term.resign();

    // Assert: each attempt in its own order; the two attempts may overlap.
    const stepsOf = (attempt: number) =>
      election.steps.filter((step) => step.endsWith(` ${attempt}`));
    assert.equal(term.signal.aborted, false);
    assert.deepEqual(stepsOf(1), [
      'open 1',
      'try 1',
      'watch 1',
      'unwatch 1',
      'close 1',
    ]);
    assert.deepEqual(stepsOf(2), [
      'open 2',
      'try 2',
      'watch 2',
      'unwatch 2',
      'release 2',
      'close 2',
    ]);
  });
});

describe('A term that its leader resigns', () => {
  test('resign stops watching, then gives the claim up, then frees it, once; a second caller waits for the first, and the signal never aborts', async () => {
    // Arrange: the release and the close answer only when the test lets them,
    // so the second resign comes while they run.
    const releasing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const close = Promise.withResolvers<void>();
    const election = new ScriptedElection(globalThis, {
      duringRelease: async () => {
        releasing.resolve();
        await release.promise;
      },
      duringClose: async () => {
        closing.resolve();
        await close.promise;
      },
    });
    const term = await election.campaign();
    assert.ok(term);

    // Act
    const events: string[] = [];
    const first = settle(term.resign()).then((result) => {
      events.push('first settled');
      return result;
    });
    await releasing.promise;
    const second = settle(term.resign()).then((result) => {
      events.push('second settled');
      return result;
    });
    await drain();
    const stepsWhileReleasing = [...election.steps];
    events.push('release answers');
    release.resolve();
    await closing.promise;
    await drain();
    events.push('close answers');
    close.resolve();
    const results = await Promise.all([first, second]);

    // Assert
    assert.deepEqual(
      events.slice(0, 2),
      ['release answers', 'close answers'],
      `A resign settled before the claim was free: ${events.join(', ')}`,
    );
    assert.ok(
      !stepsWhileReleasing.includes('close 1'),
      'The claim was freed before the release answered',
    );
    assert.deepEqual(results, [{ value: undefined }, { value: undefined }]);
    assert.equal(term.signal.aborted, false);
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'watch 1',
      'unwatch 1',
      'release 1',
      'close 1',
    ]);
  });

  test('a resign whose release fails still frees the claim, and each caller rejects with that failure', async () => {
    // Arrange
    const failure = new Error('The backend refused the release');
    const election = new ScriptedElection(globalThis, {
      releaseFails: failure,
    });
    const term = await election.campaign();
    assert.ok(term);

    // Act
    const first = await settle(term.resign());
    const second = await settle(term.resign());

    // Assert
    assert.deepEqual(first, { error: failure });
    assert.deepEqual(second, { error: failure });
    assert.deepEqual(election.steps.slice(-2), ['release 1', 'close 1']);
  });

  test('a resign whose release fails and whose close fails too rejects with a SuppressedError of the close’s failure over the release’s', async () => {
    // Arrange
    const releasing = new Error('The backend refused the release');
    const freeing = new Error('The connection to the backend is gone');
    const election = new ScriptedElection(globalThis, {
      releaseFails: releasing,
      closeFails: freeing,
    });
    const term = await election.campaign();
    assert.ok(term);

    // Act
    const result = await settle(term.resign());

    // Assert
    assert.ok('error' in result && result.error instanceof SuppressedError);
    assert.equal(result.error.suppressed, releasing);
    assert.equal(result.error.error, freeing);
    assert.deepEqual(election.steps.slice(-2), ['release 1', 'close 1']);
  });

  test('a resign whose release and close fail with one error rejects with that error, not with the error suppressed under itself', async () => {
    // Arrange: a backend whose connection is gone rejects each call with one error.
    const failure = new Error('The connection to the backend is gone');
    const election = new ScriptedElection(globalThis, {
      releaseFails: failure,
      closeFails: failure,
    });
    const term = await election.campaign();
    assert.ok(term);

    // Act
    const result = await settle(term.resign());

    // Assert
    assert.ok('error' in result);
    assert.equal(result.error, failure);
    assert.deepEqual(election.steps.slice(-2), ['release 1', 'close 1']);
  });

  void test.each(
    [
      [
        'another error',
        'The backend refused the release',
        'The connection to the backend is gone',
      ],
      [
        'another error with the same message',
        'The connection to the backend is gone',
        'The connection to the backend is gone',
      ],
    ] as const,
    ([name, releaseMessage, closeMessage]) =>
      test(`a resign whose release fails, and whose close fails with ${name}, rejects with a SuppressedError of the close’s failure over the release’s that says both failed`, async () => {
        // Arrange
        const releasing = new Error(releaseMessage);
        const freeing = new Error(closeMessage);
        const election = new ScriptedElection(globalThis, {
          releaseFails: releasing,
          closeFails: freeing,
        });
        const term = await election.campaign();
        assert.ok(term);

        // Act
        const result = await settle(term.resign());

        // Assert
        assert.ok('error' in result && result.error instanceof SuppressedError);
        assert.equal(result.error.error, freeing);
        assert.equal(result.error.suppressed, releasing);
        assert.equal(
          result.error.message,
          'The term failed to give its claim up, and failed to free it.',
        );
      }),
  );
});

describe('A term that its leader resigns clean', () => {
  test('a clean resign records the shutdown with the term’s epoch after it stops watching and before it gives the claim up', async () => {
    // Arrange
    const election = new ScriptedElection(globalThis, { tries: [7n] });
    const term = await election.campaign();
    assert.ok(term);

    // Act
    await term.resign({ clean: true });

    // Assert
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'watch 1',
      'unwatch 1',
      'record 1 at 7',
      'release 1',
      'close 1',
    ]);
  });

  test('a resign with clean set to false records nothing, as a resign without options', async () => {
    // Arrange
    const election = new ScriptedElection(globalThis, {});
    const term = await election.campaign();
    assert.ok(term);

    // Act
    await term.resign({ clean: false });

    // Assert
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'watch 1',
      'unwatch 1',
      'release 1',
      'close 1',
    ]);
  });

  test('a clean resign whose record fails still frees the claim, and each caller rejects with that failure', async () => {
    // Arrange
    const failure = new Error('The backend could not record the shutdown');
    const election = new ScriptedElection(globalThis, {
      recordFails: failure,
    });
    const term = await election.campaign();
    assert.ok(term);

    // Act
    const first = await settle(term.resign({ clean: true }));
    const second = await settle(term.resign());

    // Assert
    assert.deepEqual(first, { error: failure });
    assert.deepEqual(second, { error: failure });
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'watch 1',
      'unwatch 1',
      'record 1 at 1',
      'close 1',
    ]);
  });
});

describe('A campaign', () => {
  test('a campaign that finds the claim held until its deadline resolves undefined and frees its attempt; a timeout of 0 tries once', async () => {
    // Arrange
    const election = new ScriptedElection(globalThis, { tries: ['busy'] });

    // Act
    const once = await election.campaign();
    const steps = [...election.steps];

    // Assert
    assert.equal(once, undefined);
    assert.deepEqual(steps, ['open 1', 'try 1', 'close 1']);
  });

  test('a campaign tries again each time the wait of its backend for a change ends, until it wins, and its term carries the exact epoch that the backend gave', async (t) => {
    // Arrange: the backend's epoch is large and not one more than the last, as an etcd revision is.
    const clock = createClock();
    const election = new ScriptedElection(
      clock,
      { tries: ['busy', 'busy', 1_048_573n] },
      40,
    );

    // Act
    let won = false;
    const campaigning = election.campaign({ timeout: 1000 }).then((term) => {
      won = true;
      return term;
    });
    // The timer of the timeout and the timer of the backend's wait.
    await waitFor(
      () =>
        assert.equal(
          clock.countTimers(),
          2,
          'The campaign must wait on the clock that it was given',
        ),
      { signal: t.signal },
    );
    await clock.tickAsync(79);
    const wonEarly = won;
    await clock.tickAsync(1);
    assert.equal(won, true, 'The third try must come at exactly 80 ms');
    const term = await campaigning;

    // Assert
    assert.equal(
      wonEarly,
      false,
      'The third try must come after two waits of 40 ms',
    );
    assert.ok(term);
    assert.equal(term.epoch, 1_048_573n);
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'try 1',
      'try 1',
      'watch 1',
    ]);
    await term.resign();
  });

  test('a campaign that the backend keeps busy ends its wait at its timeout on the clock, tries one last time, and gives up', async (t) => {
    // Arrange: the backend's waits end at 40 and 80 ms; the timeout ends the third at 100 ms.
    const clock = createClock();
    const election = new ScriptedElection(clock, { tries: ['busy'] }, 40);

    // Act
    let settled = false;
    const campaigning = election.campaign({ timeout: 100 }).then((term) => {
      settled = true;
      return term;
    });
    await waitFor(() => assert.ok(clock.countTimers() >= 1), {
      signal: t.signal,
    });
    await clock.tickAsync(99);
    const settledEarly = settled;
    await clock.tickAsync(1);

    // Assert
    assert.equal(
      settledEarly,
      false,
      'The campaign must keep trying until its timeout on the clock',
    );
    assert.equal(settled, true, 'The campaign must give up at its timeout');
    assert.equal(await campaigning, undefined);
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'try 1',
      'try 1',
      'try 1',
      'close 1',
    ]);
    assert.equal(
      clock.countTimers(),
      0,
      'A campaign that gave up must not wait again',
    );
  });

  test('two campaigns of one election each get an attempt of their own, and each attempt is freed once', async () => {
    // Arrange
    const election = new ScriptedElection(globalThis, { tries: ['busy'] });

    // Act
    const results = await Promise.all([
      election.campaign({ timeout: 20 }),
      election.campaign({ timeout: 20 }),
    ]);

    // Assert
    assert.deepEqual(results, [undefined, undefined]);
    assert.deepEqual(
      election.steps.filter((step) => /open|close/.test(step)).sort(),
      ['close 1', 'close 2', 'open 1', 'open 2'],
    );
  });

  test('a step that throws frees the attempt, and when freeing fails too, the campaign rejects with a SuppressedError of the freeing error over the step’s own error', async () => {
    // Arrange
    const failure = new Error('The backend is unreachable');
    const freeing = new Error('Freeing failed too');
    const election = new ScriptedElection(globalThis, {
      tries: [failure],
      closeFails: freeing,
    });

    // Act
    const result = await settle(election.campaign());

    // Assert
    assert.ok('error' in result && result.error instanceof SuppressedError);
    assert.equal(result.error.suppressed, failure);
    assert.equal(result.error.error, freeing);
    assert.deepEqual(election.steps, ['open 1', 'try 1', 'close 1']);
  });

  test('a step and a close that fail with one error make the campaign reject with that error, not with the error suppressed under itself', async () => {
    // Arrange: a backend whose connection is gone rejects each call with one error.
    const failure = new Error('The connection to the backend is gone');
    const election = new ScriptedElection(globalThis, {
      tries: [failure],
      closeFails: failure,
    });

    // Act
    const result = await settle(election.campaign());

    // Assert
    assert.equal('error' in result && result.error, failure);
    assert.deepEqual(election.steps, ['open 1', 'try 1', 'close 1']);
  });

  void test.each(
    [
      [
        'another error',
        'The backend is unreachable',
        'The connection to the backend is gone',
      ],
      [
        'another error with the same message',
        'The connection to the backend is gone',
        'The connection to the backend is gone',
      ],
    ] as const,
    ([name, stepMessage, closeMessage]) =>
      test(`a step that fails, and a close that fails with ${name}, make the campaign reject with a SuppressedError of the close’s failure over the step’s that says both failed`, async () => {
        // Arrange
        const failure = new Error(stepMessage);
        const freeing = new Error(closeMessage);
        const election = new ScriptedElection(globalThis, {
          tries: [failure],
          closeFails: freeing,
        });

        // Act
        const result = await settle(election.campaign());

        // Assert
        assert.ok('error' in result && result.error instanceof SuppressedError);
        assert.equal(result.error.error, freeing);
        assert.equal(result.error.suppressed, failure);
        assert.equal(
          result.error.message,
          'The campaign failed while it tried its claim, and failed to free its attempt.',
        );
      }),
  );

  void test.each(
    [
      [
        'a watch that fails to start',
        (failure: Error) => ({ watchFails: failure }),
        ['open 1', 'try 1', 'watch 1', 'release 1', 'close 1'],
      ],
      [
        'a caller that leaves while the claim is won with a reason',
        (failure: Error, stop: AbortController) => ({
          duringTry: () => stop.abort(failure),
        }),
        ['open 1', 'try 1', 'release 1', 'close 1'],
      ],
    ] as const,
    ([name, script, steps]) =>
      test(`${name}, and a release and a close that fail with that one error, make the campaign reject with that error, not with the error suppressed under itself`, async () => {
        // Arrange: a backend whose connection is gone rejects each call with one error.
        const stop = new AbortController();
        const failure = new Error('The connection to the backend is gone');
        const election = new ScriptedElection(globalThis, {
          ...script(failure, stop),
          releaseFails: failure,
          closeFails: failure,
        });

        // Act
        const result = await settle(election.campaign({ signal: stop.signal }));

        // Assert
        assert.equal('error' in result && result.error, failure);
        assert.deepEqual(election.steps, steps);
      }),
  );

  test('a watch that fails to start, and a release and a close that fail with one other error, make the campaign reject with a SuppressedError of that error over the watch’s', async () => {
    // Arrange
    const failure = new Error('The lease renewal could not start');
    const gone = new Error('The connection to the backend is gone');
    const election = new ScriptedElection(globalThis, {
      watchFails: failure,
      releaseFails: gone,
      closeFails: gone,
    });

    // Act
    const result = await settle(election.campaign());

    // Assert
    assert.ok('error' in result && result.error instanceof SuppressedError);
    assert.equal(result.error.error, gone);
    assert.equal(result.error.suppressed, failure);
    assert.equal(
      result.error.message,
      'The campaign failed to begin the term of its won claim, and failed to give the claim up and free it.',
    );
  });

  test('a watch that fails to start gives the won claim up and frees it, and when giving up and freeing fail, the campaign rejects with a SuppressedError of both failures over the watch’s error', async () => {
    // Arrange
    const failure = new Error('The lease renewal could not start');
    const releasing = new Error('The release failed');
    const freeing = new Error('The close failed');
    const election = new ScriptedElection(globalThis, {
      watchFails: failure,
      releaseFails: releasing,
      closeFails: freeing,
    });

    // Act
    const result = await settle(election.campaign());

    // Assert: the close ran after the release, so its error suppresses the release's.
    assert.ok('error' in result && result.error instanceof SuppressedError);
    assert.equal(result.error.suppressed, failure);
    assert.ok(result.error.error instanceof SuppressedError);
    assert.equal(result.error.error.suppressed, releasing);
    assert.equal(result.error.error.error, freeing);
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'watch 1',
      'release 1',
      'close 1',
    ]);
  });
});

describe('A campaign that its caller stops', () => {
  test('a signal that aborted before the call rejects with its reason, and opens nothing', async () => {
    // Arrange
    const reason = new Error('Stopped before the campaign');
    const election = new ScriptedElection(globalThis, {});

    // Act
    const result = await settle(
      election.campaign({ signal: AbortSignal.abort(reason) }),
    );

    // Assert
    assert.deepEqual(result, { error: reason });
    assert.deepEqual(election.steps, []);
  });

  test('a signal that aborts while the campaign waits for its next try rejects with its reason, and frees the attempt', async (t) => {
    // Arrange
    const stop = new AbortController();
    const reason = new Error('Stopped while waiting');
    // A wait longer than this test may run: only an abort seen during the wait ends it in time.
    const election = new ScriptedElection(
      globalThis,
      { tries: ['busy'] },
      60_000,
    );

    // Act: the first try is busy, so the campaign waits for its next one.
    const campaigning = settle(
      election.campaign({ timeout: 120_000, signal: stop.signal }),
    );
    await waitFor(
      () =>
        assert.ok(
          election.steps.includes('try 1'),
          'The campaign must try the claim before it waits',
        ),
      { signal: t.signal },
    );
    stop.abort(reason);
    const result = await campaigning;

    // Assert
    assert.deepEqual(result, { error: reason });
    assert.deepEqual(election.steps, ['open 1', 'try 1', 'close 1']);
  });

  test('a claim won after the caller left is given up and freed, and when giving up and freeing fail, the campaign rejects with a SuppressedError of both failures over the signal’s reason', async () => {
    // Arrange: the caller leaves while the claim is being won, and the release and the close fail.
    const stop = new AbortController();
    const reason = new Error('Stopped while the claim was won');
    const releasing = new Error('The release failed');
    const freeing = new Error('The close failed');
    const election = new ScriptedElection(globalThis, {
      duringTry: () => stop.abort(reason),
      releaseFails: releasing,
      closeFails: freeing,
    });

    // Act
    const result = await settle(election.campaign({ signal: stop.signal }));

    // Assert: the close ran after the release, so its error suppresses the release's.
    assert.ok('error' in result && result.error instanceof SuppressedError);
    assert.equal(result.error.suppressed, reason);
    assert.ok(result.error.error instanceof SuppressedError);
    assert.equal(result.error.error.suppressed, releasing);
    assert.equal(result.error.error.error, freeing);
    assert.deepEqual(election.steps, [
      'open 1',
      'try 1',
      'release 1',
      'close 1',
    ]);
  });

  void test.each(
    [
      [
        'a watch that fails to start',
        (failure: Error) => ({ watchFails: failure }),
      ],
      [
        'a caller that leaves while the claim is won',
        (failure: Error, stop: AbortController) => ({
          duringTry: () => stop.abort(failure),
        }),
      ],
    ] as const,
    ([name, script]) =>
      test(`${name}, and a release and a close that fail with two errors, make the campaign reject with SuppressedErrors that say which steps failed`, async () => {
        // Arrange
        const stop = new AbortController();
        const failure = new Error('The term could not begin');
        const releasing = new Error('The release failed');
        const freeing = new Error('The close failed');
        const election = new ScriptedElection(globalThis, {
          ...script(failure, stop),
          releaseFails: releasing,
          closeFails: freeing,
        });

        // Act
        const result = await settle(election.campaign({ signal: stop.signal }));

        // Assert
        assert.ok('error' in result && result.error instanceof SuppressedError);
        assert.equal(result.error.suppressed, failure);
        assert.equal(
          result.error.message,
          'The campaign failed to begin the term of its won claim, and failed to give the claim up and free it.',
        );
        assert.ok(result.error.error instanceof SuppressedError);
        assert.equal(result.error.error.error, freeing);
        assert.equal(result.error.error.suppressed, releasing);
        assert.equal(
          result.error.error.message,
          'The campaign failed to give its won claim up, and failed to free it.',
        );
      }),
  );
});
