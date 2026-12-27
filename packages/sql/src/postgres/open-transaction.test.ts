import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import { Latch } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import {
  PostgresError,
  type PostgresQueryable,
  type PostgresRow,
  PostgresTransactionAlreadyClosedError,
} from './index.ts';
import { OpenTransaction, untilRolledBack } from './open-transaction.ts';

const ROWS: readonly PostgresRow[] = [];

const closed = {
  name: 'PostgresTransactionAlreadyClosedError',
  message: 'The transaction has already been committed or rolled back.',
};

/** A transaction whose statements settle by their text: Postgres fails `fail …`, and refuses `refused` with 25P02; the driver fails `driver …`, which Postgres never sees; any other succeeds. */
function transaction() {
  const sent: string[] = [];
  const open = new OpenTransaction(async (sql) => {
    sent.push(sql);
    if (sql.startsWith('fail'))
      throw new PostgresError('23505', sql, undefined);
    if (sql === 'refused') throw new PostgresError('25P02', sql, undefined);
    if (sql.startsWith('driver')) throw new TypeError(sql);
    return ROWS;
  });
  return { open, sent };
}

test('a COMMIT that the server answers with COMMIT succeeds', async () => {
  // Arrange
  const { open } = transaction();
  await open.run(async (view) => view.query('insert', []), undefined);

  // Act
  const outcome = open.committed('COMMIT');

  // Assert
  await outcome;
});

void test.each(
  [
    {
      by: 'the work',
      attempt: (view: PostgresQueryable) => view.query('fail 1', []),
    },
    {
      by: 'a nested transaction',
      attempt: (view: PostgresQueryable) =>
        view.transaction((nested) => nested.query('fail 1', [])),
    },
  ],
  ({ by, attempt }) =>
    test(`a COMMIT that the server answers with ROLLBACK rejects with the failure of a statement of ${by}, which the work caught`, async () => {
      // Arrange
      const { open } = transaction();
      await open.run(async (view) => {
        await view.query('insert', []);
        await assert.rejects(attempt(view), { message: 'fail 1' });
      }, undefined);

      // Act
      const outcome = open.committed('ROLLBACK');

      // Assert
      await assert.rejects(outcome, { message: 'fail 1' });
    }),
);

test('a COMMIT that the server answers with ROLLBACK, when no statement of the transaction failed, rejects with PostgresError 25P02', async () => {
  // Arrange
  const { open } = transaction();
  await open.run(async (view) => view.query('insert', []), undefined);

  // Act
  const outcome = open.committed('ROLLBACK');

  // Assert
  await assert.rejects(outcome, (error) => {
    assert.ok(error instanceof PostgresError);
    assert.equal(error.sqlState, '25P02');
    return true;
  });
});

test('a failure before a statement that succeeded is forgotten: a COMMIT answered with ROLLBACK rejects with the failure after it', async () => {
  // Arrange
  const { open } = transaction();
  await open.run(async (view) => {
    await assert.rejects(view.query('fail 1', []), { message: 'fail 1' });
    await view.query('ROLLBACK TO SAVEPOINT s', []);
    await assert.rejects(view.query('fail 2', []), { message: 'fail 2' });
  }, undefined);

  // Act
  const outcome = open.committed('ROLLBACK');

  // Assert
  await assert.rejects(outcome, { message: 'fail 2' });
});

test('of two failures, the one whose statement was sent first rejects the transaction, also when the other settles first', async () => {
  // Arrange
  const first = Promise.withResolvers<readonly PostgresRow[]>();
  const open = new OpenTransaction((sql) =>
    sql === 'first' ? first.promise : Promise.reject(new Error(sql)),
  );
  await open.run(async (view) => {
    void view.query('first', []);
    await assert.rejects(view.query('second', []), { message: 'second' });
  }, undefined);
  first.reject(new Error('first'));

  // Act
  const outcome = open.committed('ROLLBACK');

  // Assert
  await assert.rejects(outcome, { message: 'first' });
});

test('the failure of a statement that Postgres never saw is not the cause of a rollback, when a later one failed on the server', async () => {
  // Arrange
  const { open } = transaction();
  await open.run(async (view) => {
    await assert.rejects(view.query('driver 1', []), { message: 'driver 1' });
    await assert.rejects(view.query('fail 2', []), { message: 'fail 2' });
    await assert.rejects(view.query('refused', []), { message: 'refused' });
  }, undefined);

  // Act
  const outcome = open.committed('ROLLBACK');

  // Assert
  await assert.rejects(outcome, { message: 'fail 2' });
});

void test.each(
  [
    {
      thrown: 'the 25P02 of a later statement',
      caught: ['fail 1'],
      last: 'refused',
      failure: 'fail 1',
      kind: PostgresError,
    },
    {
      thrown: 'the 25P02 of a later statement, after a driver failure',
      caught: ['driver 1', 'fail 2'],
      last: 'refused',
      failure: 'fail 2',
      kind: PostgresError,
    },
    {
      thrown: 'the 25P02 of a later statement, after only a driver failure',
      caught: ['driver 1'],
      last: 'refused',
      failure: 'driver 1',
      kind: TypeError,
    },
    {
      thrown: 'a 25P02 whose cause no statement of the transaction is',
      caught: [],
      last: 'refused',
      failure: 'refused',
      kind: PostgresError,
    },
    {
      thrown: 'another failure of a later statement',
      caught: ['driver 1'],
      last: 'fail 2',
      failure: 'fail 2',
      kind: PostgresError,
    },
  ],
  ({ thrown, caught, last, failure, kind }) =>
    test(`a transaction whose work threw ${thrown} rejects with "${failure}"`, async () => {
      // Arrange
      const { open } = transaction();
      const error: unknown = await open
        .run(async (view) => {
          await Promise.allSettled(caught.map((sql) => view.query(sql, [])));
          await view.query(last, []);
        }, undefined)
        .catch((reason: unknown) => reason);

      // Act
      const rejected = await open.rollbackFailure(error);

      // Assert
      assert.ok(rejected instanceof kind);
      assert.equal(rejected.message, failure);
    }),
);

test('a rolled back transaction rejects with the error that its work threw itself, also after a statement failed', async () => {
  // Arrange
  const { open } = transaction();
  const own = new Error('the work failed');
  const thrown: unknown = await open
    .run(async (view) => {
      await assert.rejects(view.query('fail 1', []), { message: 'fail 1' });
      throw own;
    }, undefined)
    .catch((error: unknown) => error);

  // Act
  const failure = await open.rollbackFailure(thrown);

  // Assert
  assert.equal(failure, own);
});

test('a failure that the work did not read rejects the transaction, also when a later statement succeeded', async () => {
  // Arrange
  const { open } = transaction();

  // Act
  const outcome = open.run(async (view) => {
    void view.query('driver 1', []);
    await view.query('insert', []);
  }, undefined);

  // Assert
  await assert.rejects(outcome, { name: 'TypeError', message: 'driver 1' });
});

void test.each(
  [
    { when: 'had aborted before the call', early: true },
    { when: 'aborts while the statement runs', early: false },
  ],
  ({ when, early }) =>
    test(`a statement whose own signal ${when}, which the work did not read, rejects the transaction with the reason`, async () => {
      // Arrange
      const reason = new Error('the caller left');
      const controller = new AbortController();
      const answer = Promise.withResolvers<readonly PostgresRow[]>();
      const open = new OpenTransaction(() => answer.promise);

      // Act
      const outcome = open.run(async (view) => {
        if (early) controller.abort(reason);
        void view.query('insert', [], { signal: controller.signal });
        controller.abort(reason);
      }, undefined);

      // Assert
      await assert.rejects(outcome, (error) => error === reason);
    }),
);

test('a failure that comes after the work resolved, and that nobody reads, rejects the wait for the statements', async () => {
  // Arrange
  const answer = Promise.withResolvers<readonly PostgresRow[]>();
  const open = new OpenTransaction(() => answer.promise);
  await open.run(async (view) => {
    void view.query('insert', []);
  }, undefined);

  // Act
  const settled = open.settled();
  answer.reject(new Error('late'));

  // Assert
  await assert.rejects(settled, { message: 'late' });
});

void test.each(
  [
    { tags: [['COMMIT']], stillOpen: false },
    { tags: [['COMMIT', 'BEGIN']], stillOpen: true },
    { tags: [['ROLLBACK', 'BEGIN', 'INSERT']], stillOpen: true },
    { tags: [['ROLLBACK', 'START TRANSACTION']], stillOpen: true },
    { tags: [['SELECT'], ['ROLLBACK']], stillOpen: false },
  ],
  ({ tags, stillOpen }) =>
    test(`answers with the command tags ${JSON.stringify(tags)} tell that the work ended the transaction: it rejects with PostgresTransactionAlreadyClosedError, and sends no later statement`, async () => {
      // Arrange
      const sent: string[] = [];
      const open: OpenTransaction = new OpenTransaction(async (text) => {
        sent.push(text);
        await open.answered(tags[Number(text)] ?? [], async () => stillOpen);
        return ROWS;
      });

      // Act
      const outcome = open.run(async (view) => {
        for (const index of tags.keys()) await view.query(String(index), []);
        await assert.rejects(view.query('insert', []), closed);
      }, undefined);

      // Assert
      await assert.rejects(outcome, closed);
      assert.deepEqual(sent, [...tags.keys()].map(String));
    }),
);

void test.each(
  [
    { tags: ['SAVEPOINT', 'ROLLBACK'], of: 'a ROLLBACK TO SAVEPOINT' },
    { tags: ['BEGIN'], of: 'a BEGIN, which Postgres ignores in a transaction' },
    {
      tags: ['ROLLBACK', 'BEGIN'],
      of: 'a ROLLBACK TO SAVEPOINT, and of a BEGIN after Postgres said that a transaction is open,',
    },
  ],
  ({ tags, of }) =>
    test(`the command tags of ${of} leave the transaction open`, async () => {
      // Arrange
      const sent: string[] = [];
      const open: OpenTransaction = new OpenTransaction(async (text) => {
        sent.push(text);
        await open.answered([text], async () => true);
        return ROWS;
      });

      // Act
      await open.run(async (view) => {
        for (const tag of tags) await view.query(tag, []);
        await view.query('INSERT', []);
      }, undefined);
      await open.committed('COMMIT');

      // Assert
      assert.deepEqual(sent, [...tags, 'INSERT']);
    }),
);

void test.each(
  [
    { tag: 'PREPARE TRANSACTION', driver: 'postgres.js' },
    { tag: 'PREPARE', driver: 'pg' },
  ],
  ({ tag, driver }) =>
    test(`the command tag of a PREPARE TRANSACTION on ${driver} lets the next statement of the work through, so that it can send its COMMIT PREPARED`, async () => {
      // Arrange
      const sent: string[] = [];
      const open: OpenTransaction = new OpenTransaction(async (text) => {
        sent.push(text);
        await open.answered(text === 'prepare' ? [tag] : [], async () => false);
        return ROWS;
      });

      // Act
      await open.run(async (view) => {
        await view.query('prepare', []);
        await view.query('commit prepared', []);
      }, undefined);

      // Assert
      assert.deepEqual(sent, ['prepare', 'commit prepared']);
    }),
);

test('a BEGIN answered while Postgres is asked about the ROLLBACK before it tells that the work ended the transaction, also when Postgres then says that one is open', async () => {
  // Arrange
  const question = Promise.withResolvers<boolean>();
  const open: OpenTransaction = new OpenTransaction(async (text) => {
    await open.answered([text], () => question.promise);
    return ROWS;
  });

  // Act
  const outcome = open.run(async (view) => {
    const rollback = view.query('ROLLBACK', []);
    await view.query('BEGIN', []);
    question.resolve(true);
    await rollback;
  }, undefined);

  // Assert
  await assert.rejects(outcome, closed);
});

test('Postgres is asked once about a ROLLBACK, also when it answers another statement before the question', async () => {
  // Arrange
  const question = Promise.withResolvers<boolean>();
  let asked = 0;
  const open: OpenTransaction = new OpenTransaction(async (text) => {
    await open.answered([text], () => {
      asked += 1;
      return question.promise;
    });
    return ROWS;
  });

  // Act
  await open.run(async (view) => {
    const rollback = view.query('ROLLBACK', []);
    await view.query('INSERT', []);
    question.resolve(true);
    await rollback;
  }, undefined);

  // Assert
  assert.equal(asked, 1);
});

test('the word of Postgres on a ROLLBACK TO SAVEPOINT says nothing of a ROLLBACK after it: a BEGIN behind that one still tells that the work ended the transaction', async () => {
  // Arrange
  const first = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<boolean>();
  const questions = [first, second].values();
  const open: OpenTransaction = new OpenTransaction(async (text) => {
    await open.answered([text], async () => questions.next().value?.promise);
    return ROWS;
  });

  // Act
  const outcome = open.run(async (view) => {
    const toSavepoint = view.query('ROLLBACK', []);
    const rollback = view.query('ROLLBACK', []);
    first.resolve(true);
    await toSavepoint;
    await view.query('BEGIN', []);
    second.resolve(true);
    await rollback;
  }, undefined);

  // Assert
  await assert.rejects(outcome, closed);
});

test('a BEGIN after a ROLLBACK about which Postgres could not say anything tells that the work ended the transaction', async () => {
  // Arrange
  const open: OpenTransaction = new OpenTransaction(async (text) => {
    await open.answered([text], async () => undefined);
    return ROWS;
  });

  // Act
  const outcome = open.run(async (view) => {
    await view.query('ROLLBACK', []);
    await view.query('BEGIN', []);
  }, undefined);

  // Assert
  await assert.rejects(outcome, closed);
});

test('a ROLLBACK answered after a COMMIT of the work does not hide that COMMIT', async () => {
  // Arrange
  const answers = Promise.withResolvers<undefined>();
  const open: OpenTransaction = new OpenTransaction(async (text) => {
    await answers.promise;
    await open.answered([text], async () => true);
    return ROWS;
  });

  // Act
  const outcome = open.run(async (view) => {
    const sent = [view.query('COMMIT', []), view.query('ROLLBACK', [])];
    answers.resolve(undefined);
    await Promise.all(sent);
  }, undefined);

  // Assert
  await assert.rejects(outcome, closed);
});

test('a COMMIT for which Postgres had no open transaction rejects with PostgresTransactionAlreadyClosedError: the work had ended it', async () => {
  // Arrange
  const { open } = transaction();
  await open.run(async (view) => view.query('insert', []), undefined);

  // Act
  const outcome = open.committed(undefined);

  // Assert
  await assert.rejects(outcome, closed);
});

void test.each(
  [
    { begins: 'accepted', then: 'throws', rejects: closed.message },
    { begins: 'accepted', then: 'is aborted', rejects: closed.message },
    { begins: 'refused', then: 'throws', rejects: 'the work failed' },
    { begins: 'refused', then: 'is aborted', rejects: 'the caller left' },
  ],
  ({ begins, then, rejects }) =>
    test(`a transaction whose BEGIN Postgres ${begins}, whose work ${then}, and for whose ROLLBACK Postgres had no open transaction, rejects with "${rejects}"`, async () => {
      // Arrange
      const { open } = transaction();
      const controller = new AbortController();

      // Act
      const outcome = open.end(
        {
          work: async () => {
            if (begins === 'accepted') open.began();
            if (then === 'is aborted')
              controller.abort(new Error('the caller left'));
            throw new Error('the work failed');
          },
          commit: async () => 'COMMIT',
          rollback: async () => false,
        },
        controller.signal,
      );

      // Assert
      await assert.rejects(outcome, { message: rejects });
    }),
);

test('a failure that the work caught and undid does not fail the transaction, also when the driver settles it after the success of a later statement that the work waited for', async () => {
  // Arrange
  const answer = Promise.withResolvers<readonly PostgresRow[]>();
  const saved = Promise.withResolvers<readonly PostgresRow[]>();
  const answers = new Map([
    ['fail', answer.promise],
    ['SAVEPOINT s', saved.promise],
  ]);
  const open = new OpenTransaction(async (sql) => answers.get(sql) ?? ROWS);
  const caught: Promise<PromiseSettledResult<unknown>[]>[] = [];

  // Act
  const value = await open.run(async (view) => {
    const savepoint = view.query('SAVEPOINT s', []);
    caught.push(Promise.allSettled([view.query('fail', [])]));
    await view.query('ROLLBACK TO s', []);
    saved.resolve(ROWS);
    await savepoint;
    answer.reject(new Error('fail'));
    return 'committed';
  }, undefined);

  // Assert
  assert.equal(value, 'committed');
  const [[settled] = []] = await Promise.all(caught);
  assert.equal(settled?.status, 'rejected');
});

test('a transaction whose work did not wait for a helper waits for the statement in flight of the helper, and not for the helper', async () => {
  // Arrange
  const answer = Promise.withResolvers<readonly PostgresRow[]>();
  const open = new OpenTransaction(() => answer.promise);
  const never = Promise.withResolvers<never>();
  const order: string[] = [];

  // Act
  const run = open
    .run(async (view) => {
      void view.query('insert', []).then(() => {
        order.push('statement');
        return never.promise;
      });
    }, undefined)
    .then(() => order.push('transaction'));
  await afterPendingReactions();
  answer.resolve(ROWS);
  await run;

  // Assert
  assert.deepEqual(order, ['statement', 'transaction']);
});

test('a further call of a helper that the work did not wait for rejects the transaction, also when the helper makes it many reactions after its statement settled', async () => {
  // Arrange
  const answer = Promise.withResolvers<readonly PostgresRow[]>();
  const open = new OpenTransaction(() => answer.promise);
  const helpers: Promise<unknown>[] = [];

  // Act
  const outcome = open.run(async (view) => {
    const help = async () => {
      await view.query('insert', []);
      for (let reaction = 0; reaction < 100; reaction += 1)
        await Promise.resolve();
      await view.query('insert', []);
    };
    helpers.push(help().catch((error: unknown) => error));
  }, undefined);
  answer.resolve(ROWS);

  // Assert
  await assert.rejects(outcome, closed);
  const [refused] = await Promise.all(helpers);
  assert.ok(refused instanceof PostgresTransactionAlreadyClosedError);
});

void test.each(
  [
    {
      how: 'awaited',
      read: async (call: Promise<unknown>) => {
        await assert.rejects(call, { message: 'driver 1' });
      },
    },
    {
      how: 'awaited after another statement',
      read: async (call: Promise<unknown>, view: PostgresQueryable) => {
        await view.query('insert', []);
        await assert.rejects(call, { message: 'driver 1' });
      },
    },
    {
      how: 'read through Promise.allSettled',
      read: async (call: Promise<unknown>) => {
        await Promise.allSettled([call]);
      },
    },
  ],
  ({ how, read }) =>
    test(`a failure that the work ${how} and dropped does not reject the transaction when Postgres commits it`, async () => {
      // Arrange
      const { open } = transaction();

      // Act
      const value = await open.run(async (view) => {
        await read(view.query('driver 1', []), view);
        return 'done';
      }, undefined);
      await open.settled();
      await open.committed('COMMIT');

      // Assert
      assert.equal(value, 'done');
    }),
);

test('after the signal of the transaction aborted, the failures of a statement in flight, of a late one and of a late inner transaction, which nobody reads, are no unhandled rejections', async () => {
  // Arrange
  const unhandled: unknown[] = [];
  const record = (error: unknown) => {
    unhandled.push(error);
  };
  process.on('unhandledRejection', record);
  try {
    const reason = new Error('the caller left');
    const controller = new AbortController();
    const answer = Promise.withResolvers<readonly PostgresRow[]>();
    const open = new OpenTransaction(() => answer.promise);
    const views: PostgresQueryable[] = [];
    const outcome = open.run(async (view) => {
      views.push(view);
      void view.query('insert', []);
      await answer.promise;
    }, controller.signal);

    // Act
    controller.abort(reason);
    await assert.rejects(outcome, (error) => error === reason);
    void views[0]?.query('late', []);
    void views[0]?.transaction(async () => {});
    answer.reject(new Error('canceled'));
    await afterPendingReactions();

    // Assert
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
});

test('after the signal of the transaction aborted, a late inner transaction with an isolation level rejects with the reason', async () => {
  // Arrange
  const { open } = transaction();
  const reason = new Error('the caller left');
  const isReason = (error: unknown) => error === reason;
  const controller = new AbortController();
  const opened = Promise.withResolvers<PostgresQueryable>();
  const outcome = open.run(async (view) => {
    opened.resolve(view);
    await new Latch().wait();
  }, controller.signal);
  const view = await opened.promise;
  controller.abort(reason);
  await assert.rejects(outcome, isReason);

  // Act
  const late = view.transaction(async () => {}, {
    isolationLevel: 'serializable',
  });

  // Assert
  await assert.rejects(late, isReason);
});

/** The error of an ErrorResponse, whose severity both drivers give in `severity`. */
const answer = (sqlState: string, message: string, severity = 'ERROR') =>
  new PostgresError(sqlState, message, { severity });

/** What a statement rejects with that a cancel stopped. */
const canceled = () =>
  answer('57014', 'canceling statement due to user request');

void test.each(
  [
    {
      moment: 'an abort while the last statements of the work ended',
      abortedIn: 'work',
      commit: async () => 'COMMIT',
      ends: { rejects: 'the caller left' },
      sent: ['ROLLBACK'],
    },
    {
      moment: 'an abort whose cancel stops the COMMIT',
      abortedIn: 'commit',
      commit: async () => {
        throw canceled();
      },
      ends: { rejects: 'the caller left' },
      sent: ['COMMIT', 'ROLLBACK'],
    },
    {
      moment: 'an abort before Postgres answers the COMMIT with ROLLBACK',
      abortedIn: 'commit',
      commit: async () => 'ROLLBACK',
      ends: { rejects: 'the caller left' },
      sent: ['COMMIT'],
    },
    {
      moment: 'an abort before Postgres answers the COMMIT with COMMIT',
      abortedIn: 'commit',
      commit: async () => 'COMMIT',
      ends: { resolves: 'value' },
      sent: ['COMMIT'],
    },
    {
      moment: 'an abort during the ROLLBACK after a COMMIT that failed',
      abortedIn: 'rollback',
      commit: async () => {
        throw answer('23503', 'no such parent');
      },
      ends: { rejects: 'the caller left' },
      sent: ['COMMIT', 'ROLLBACK'],
    },
    {
      moment: 'a COMMIT that failed, with no abort',
      abortedIn: 'never',
      commit: async () => {
        throw answer('23503', 'no such parent');
      },
      ends: { rejects: 'no such parent' },
      sent: ['COMMIT', 'ROLLBACK'],
    },
  ],
  ({ moment, abortedIn, commit, ends, sent }) =>
    test(`${moment}: the transaction sends ${sent.join(' and ')}, and ${ends.rejects === undefined ? 'resolves' : `rejects with "${ends.rejects}"`}`, async () => {
      // Arrange
      const { open } = transaction();
      const controller = new AbortController();
      const ending: string[] = [];
      const abortIn = (step: string) => {
        if (step === abortedIn) controller.abort(new Error('the caller left'));
      };

      // Act
      const outcome = open.end(
        {
          work: async () => {
            const value = await open.run(async (view) => {
              await view.query('insert', []);
              return 'value';
            }, controller.signal);
            abortIn('work');
            return value;
          },
          commit: () => {
            ending.push('COMMIT');
            abortIn('commit');
            return commit();
          },
          rollback: async () => {
            ending.push('ROLLBACK');
            abortIn('rollback');
            return true;
          },
        },
        controller.signal,
      );

      // Assert
      if (ends.rejects === undefined)
        assert.equal(await outcome, ends.resolves);
      else await assert.rejects(outcome, { message: ends.rejects });
      assert.deepEqual(ending, sent);
    }),
);

test('a transaction whose ROLLBACK fails after an abort rejects with the reason', async () => {
  // Arrange
  const { open } = transaction();
  const reason = new Error('the caller left');
  const controller = new AbortController();

  // Act
  const outcome = open.end(
    {
      work: () =>
        open.run(async () => {
          controller.abort(reason);
        }, controller.signal),
      commit: async () => 'COMMIT',
      rollback: async () => {
        throw new Error('the connection closed');
      },
    },
    controller.signal,
  );

  // Assert
  await assert.rejects(outcome, (error) => error === reason);
});

test('a transaction whose COMMIT fails, and whose ROLLBACK then fails too, rejects with the error of the COMMIT', async () => {
  // Arrange
  const { open } = transaction();
  const ended = new PostgresError(
    '57P01',
    'terminating connection due to administrator command',
    undefined,
  );

  // Act
  const outcome = open.end(
    {
      work: () => open.run(async () => {}, undefined),
      commit: async () => {
        throw ended;
      },
      rollback: async () => {
        throw new Error('the connection closed');
      },
    },
    undefined,
  );

  // Assert
  await assert.rejects(outcome, (error) => error === ended);
});

void test.each(
  [
    { severity: 'FATAL', sqlState: '57P01' },
    { severity: 'FATAL', sqlState: 'XX000' },
    { severity: 'PANIC', sqlState: 'XX001' },
    // pg gives the severity in the language of the server.
    { severity: 'ВАЖНО', sqlState: '57P01' },
    { severity: 'ERROR', sqlState: '08000' },
    { severity: 'ERROR', sqlState: '08P01' },
    { severity: 'ERROR', sqlState: '40003' },
    { severity: 'ERROR', sqlState: '40001', gets: 'the caller left' },
    { severity: 'ERROR', sqlState: '23514', gets: 'the caller left' },
    { severity: 'ERROR', sqlState: '58000', gets: 'the caller left' },
  ],
  ({ severity, sqlState, gets = 'the COMMIT' }) =>
    test(`a transaction whose COMMIT fails with ${severity} ${sqlState}, after an abort, rejects with "${gets}"`, async () => {
      // Arrange
      const { open } = transaction();
      const controller = new AbortController();

      // Act
      const outcome = open.end(
        {
          work: () => open.run(async () => {}, controller.signal),
          commit: async () => {
            controller.abort(new Error('the caller left'));
            throw answer(sqlState, 'the COMMIT', severity);
          },
          rollback: async () => true,
        },
        controller.signal,
      );

      // Assert
      await assert.rejects(outcome, { message: gets });
    }),
);

test('a ROLLBACK that late cancels stop goes out again until it runs', async () => {
  // Arrange
  const answers = [Promise.reject(canceled()), Promise.reject(canceled())];
  for (const answer of answers) answer.catch(() => {});
  let sends = 0;

  // Act
  const wasOpen = await untilRolledBack(async () => {
    const outcome = answers[sends];
    sends += 1;
    await outcome;
  });

  // Assert
  assert.equal(wasOpen, true);
  assert.equal(sends, 3);
});

test('a ROLLBACK that Postgres refuses because no transaction is open does not go out again, and says so', async () => {
  // Arrange
  let sends = 0;

  // Act
  const wasOpen = await untilRolledBack(async () => {
    sends += 1;
    throw answer('25P01', 'no transaction');
  });

  // Assert
  assert.equal(wasOpen, false);
  assert.equal(sends, 1);
});

test('a ROLLBACK that fails for another cause does not go out again', async () => {
  // Arrange
  let sends = 0;

  // Act
  const outcome = untilRolledBack(async () => {
    sends += 1;
    throw new Error('the connection closed');
  });

  // Assert
  await assert.rejects(outcome, { message: 'the connection closed' });
  assert.equal(sends, 1);
});

void test.each(
  [
    { end: 'resolved', settle: async () => {} },
    {
      end: 'threw',
      settle: async () => {
        throw new Error('the work failed');
      },
    },
  ],
  ({ end, settle }) =>
    test(`after the work ${end}, a statement and a nested transaction reject with PostgresTransactionAlreadyClosedError, send nothing and run no work`, async () => {
      // Arrange
      const { open, sent } = transaction();
      const views: PostgresQueryable[] = [];
      await Promise.allSettled([
        open.run(async (view) => {
          views.push(view);
          await settle();
        }, undefined),
      ]);
      const [view] = views;
      assert.ok(view);
      const ran: string[] = [];

      // Act
      const statement = view.query('late', []);
      const nested = view.transaction(async () => {
        ran.push('nested');
      });

      // Assert
      await assert.rejects(statement, (error) => {
        assert.ok(error instanceof PostgresTransactionAlreadyClosedError);
        assert.ok(!(error instanceof PostgresError));
        return true;
      });
      await assert.rejects(statement, closed);
      await assert.rejects(nested, closed);
      assert.deepEqual({ sent, ran }, { sent: [], ran: [] });
    }),
);

test('a statement with a signal that already aborted rejects with its reason and sends nothing, in the transaction and after its end, and so does a nested transaction after the end', async () => {
  // Arrange
  const { open, sent } = transaction();
  const reason = new Error('the caller left');
  const signal = AbortSignal.abort(reason);
  const views: PostgresQueryable[] = [];
  const isReason = (error: unknown) => error === reason;

  // Act and assert
  await open.run(async (view) => {
    views.push(view);
    await assert.rejects(view.query('insert', [], { signal }), isReason);
  }, undefined);
  const [view] = views;
  assert.ok(view);
  await assert.rejects(view.query('late', [], { signal }), isReason);
  await assert.rejects(
    view.transaction(async () => {}, { signal }),
    isReason,
  );
  assert.deepEqual(sent, []);
});

const innerRuns = {
  name: 'TypeError',
  message:
    'An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.',
};

type Hold = (outer: PostgresQueryable) => Promise<PostgresQueryable>;

void test.each(
  [
    {
      second: 'beside an inner transaction',
      place: async (outer: PostgresQueryable, hold: Hold) => {
        await hold(outer);
        return outer;
      },
      held: 1,
    },
    {
      second: 'beside an inner transaction that opened one of its own',
      place: async (outer: PostgresQueryable, hold: Hold) => {
        await hold(await hold(outer));
        return outer;
      },
      held: 2,
    },
    {
      second: 'on an inner transaction, beside the one that it opened',
      place: async (outer: PostgresQueryable, hold: Hold) => {
        const inner = await hold(outer);
        await hold(inner);
        return inner;
      },
      held: 2,
    },
    {
      second:
        'beside the inner transaction that an ended inner transaction did not wait for',
      place: async (outer: PostgresQueryable, hold: Hold) => {
        await outer.transaction(hold);
        return outer;
      },
      held: 1,
    },
  ],
  ({ second, place, held }) =>
    test(`a statement and a second inner transaction, ${second}, reject with a TypeError, run no work and send nothing, and the others go on`, async () => {
      // Arrange
      const { open, sent } = transaction();
      const gate = new Latch();
      const running: Promise<unknown>[] = [];
      const hold: Hold = async (outer) => {
        const started = Promise.withResolvers<PostgresQueryable>();
        const own = running.length;
        running.push(
          outer.transaction(async (inner) => {
            started.resolve(inner);
            await gate.wait();
            await Promise.all(running.slice(own + 1));
            await inner.query('held', []);
          }),
        );
        return started.promise;
      };

      // Act
      const value = await open.run(async (outer) => {
        const at = await place(outer, hold);
        await assert.rejects(at.query('beside', []), innerRuns);
        await assert.rejects(
          at.transaction((inner) => inner.query('second', [])),
          innerRuns,
        );
        gate.open();
        await Promise.all(running);
        await outer.transaction((inner) => inner.query('after', []));
        return 'the value of the work';
      }, undefined);

      // Assert
      assert.equal(value, 'the value of the work');
      assert.deepEqual(sent, [
        ...Array.from({ length: held }, () => 'held'),
        'after',
      ]);
    }),
);

void test.each(
  [
    {
      next: 'after one that ended',
      open: async (outer: PostgresQueryable) => {
        await outer.transaction((inner) => inner.query('first', []));
        await outer.transaction((inner) => inner.query('second', []));
      },
    },
    {
      next: 'after one whose work threw',
      open: async (outer: PostgresQueryable) => {
        const failure = new Error('the inner work failed');
        await assert.rejects(
          outer.transaction(async (inner) => {
            await inner.query('first', []);
            throw failure;
          }),
          (error) => error === failure,
        );
        await outer.transaction((inner) => inner.query('second', []));
      },
    },
    {
      next: 'after one whose own signal aborted, whose work never ends',
      open: async (outer: PostgresQueryable) => {
        const controller = new AbortController();
        const reason = new Error('the caller left');
        const aborted = outer.transaction(
          async (inner) => {
            await inner.query('first', []);
            controller.abort(reason);
            await new Latch().wait();
          },
          { signal: controller.signal },
        );
        await assert.rejects(aborted, (error) => error === reason);
        await outer.transaction((inner) => inner.query('second', []));
      },
    },
    {
      next: 'that an inner transaction opens itself',
      open: async (outer: PostgresQueryable) => {
        await outer.transaction(async (inner) => {
          await inner.query('first', []);
          await inner.transaction((nested) => nested.query('second', []));
        });
      },
    },
    {
      next: 'beside statements of the transaction that run',
      open: async (outer: PostgresQueryable) => {
        await Promise.all([
          outer.query('first', []),
          outer.transaction((inner) => inner.query('second', [])),
        ]);
      },
    },
  ],
  ({ next, open: opens }) =>
    test(`an inner transaction ${next} runs`, async () => {
      // Arrange
      const { open, sent } = transaction();

      // Act
      await open.run(opens, undefined);

      // Assert
      assert.deepEqual(sent, ['first', 'second']);
    }),
);

void test.each(
  [
    {
      ended: 'resolved',
      place: (outer: PostgresQueryable) =>
        outer.transaction(async (inner) => inner),
    },
    {
      ended: 'rejected',
      place: async (outer: PostgresQueryable) => {
        const opened = Promise.withResolvers<PostgresQueryable>();
        await assert.rejects(
          outer.transaction(async (inner) => {
            opened.resolve(inner);
            throw new Error('the inner work failed');
          }),
          { message: 'the inner work failed' },
        );
        return opened.promise;
      },
    },
    {
      ended: 'resolved, beside another one that runs',
      place: async (
        outer: PostgresQueryable,
        hold: (outer: PostgresQueryable) => void,
      ) => {
        const ended = await outer.transaction(async (inner) => inner);
        hold(outer);
        return ended;
      },
    },
  ],
  ({ ended, place }) =>
    test(`on an inner transaction that ${ended}, a statement and an inner transaction reject with PostgresTransactionAlreadyClosedError, run no work and send nothing, and the outer one goes on`, async () => {
      // Arrange
      const { open, sent } = transaction();
      const gate = new Latch();
      const running: Promise<unknown>[] = [];
      const hold = (outer: PostgresQueryable) => {
        running.push(outer.transaction(() => gate.wait()));
      };

      // Act
      await open.run(async (outer) => {
        const at = await place(outer, hold);
        await assert.rejects(at.query('late', []), closed);
        await assert.rejects(
          at.transaction((inner) => inner.query('late', [])),
          closed,
        );
        gate.open();
        await Promise.all(running);
        await outer.query('after', []);
      }, undefined);

      // Assert
      assert.deepEqual(sent, ['after']);
    }),
);

test('on an inner transaction whose own signal aborted, a statement rejects with the reason and sends nothing, and the outer one goes on', async () => {
  // Arrange
  const { open, sent } = transaction();
  const controller = new AbortController();
  const reason = new Error('the caller left');
  const isReason = (error: unknown) => error === reason;

  // Act
  await open.run(async (outer) => {
    const opened = Promise.withResolvers<PostgresQueryable>();
    const aborted = outer.transaction(
      async (inner) => {
        opened.resolve(inner);
        controller.abort(reason);
        await new Latch().wait();
      },
      { signal: controller.signal },
    );
    await assert.rejects(aborted, isReason);
    const inner = await opened.promise;
    await assert.rejects(inner.query('late', []), isReason);
    await outer.query('after', []);
  }, undefined);

  // Assert
  assert.deepEqual(sent, ['after']);
});

void test.each(
  [
    {
      on: 'a transaction',
      place: (
        outer: PostgresQueryable,
        work: (at: PostgresQueryable) => Promise<unknown>,
      ) => work(outer),
    },
    {
      on: 'an inner transaction',
      place: (
        outer: PostgresQueryable,
        work: (at: PostgresQueryable) => Promise<unknown>,
      ) => outer.transaction(work),
    },
  ],
  ({ on, place }) =>
    test(`statements at once on ${on}, with no inner transaction of it running, run in the order sent`, async () => {
      // Arrange
      const { open, sent } = transaction();

      // Act
      await open.run(
        (outer) =>
          place(outer, (at) =>
            Promise.all([
              at.query('first', []),
              at.query('second', []),
              at.query('third', []),
            ]),
          ),
        undefined,
      );

      // Assert
      assert.deepEqual(sent, ['first', 'second', 'third']);
    }),
);

/** The calls that a transaction can refuse. */
const calls = {
  'a statement': (at: PostgresQueryable, options?: { signal: AbortSignal }) =>
    at.query('refused', [], options),
  'an inner transaction': (
    at: PostgresQueryable,
    options?: { signal: AbortSignal },
  ) => at.transaction((inner) => inner.query('refused', []), options),
  'an inner transaction with an isolation level': (
    at: PostgresQueryable,
    options?: { signal: AbortSignal },
  ) =>
    at.transaction((inner) => inner.query('refused', []), {
      ...options,
      isolationLevel: 'serializable',
    }),
};

const levelRefused = {
  name: 'TypeError',
  message:
    "A transaction that runs cannot change its isolation level, and an inner transaction joins the outer one; it got 'serializable'.",
};

const refusalOf = {
  'on the transaction': levelRefused,
  'beside an inner transaction': innerRuns,
  'on an inner transaction that ended': closed,
};

const refusals = [
  { call: 'a statement', at: 'beside an inner transaction' },
  { call: 'an inner transaction', at: 'beside an inner transaction' },
  { call: 'a statement', at: 'on an inner transaction that ended' },
  { call: 'an inner transaction', at: 'on an inner transaction that ended' },
  {
    call: 'an inner transaction with an isolation level',
    at: 'on the transaction',
  },
  {
    call: 'an inner transaction with an isolation level',
    at: 'beside an inner transaction',
  },
  {
    call: 'an inner transaction with an isolation level',
    at: 'on an inner transaction that ended',
  },
] as const;

/** Makes the refused call, and lets `settle` read it or leave it. */
async function refuse(
  outer: PostgresQueryable,
  { call, at }: (typeof refusals)[number],
  settle: (refused: Promise<unknown>) => Promise<void>,
  options?: { signal: AbortSignal },
): Promise<void> {
  if (at === 'on the transaction') {
    await settle(calls[call](outer, options));
    return;
  }
  if (at === 'on an inner transaction that ended') {
    const ended = await outer.transaction(async (inner) => inner);
    await settle(calls[call](ended, options));
    return;
  }
  const gate = new Latch();
  const running = outer.transaction(() => gate.wait());
  await settle(calls[call](outer, options));
  gate.open();
  await running;
}

void test.each(refusals, (refusal) =>
  test(`${refusal.call} ${refusal.at}, which nobody reads, lets the work go on, and its failure rejects the transaction and is no unhandled rejection`, async () => {
    // Arrange
    const { open, sent } = transaction();

    // Act: the runner fails a test that has an unhandled rejection.
    const outcome = open.run(async (outer) => {
      await refuse(outer, refusal, async (refused) => {
        void refused;
      });
      await outer.query('after', []);
    }, undefined);

    // Assert
    await assert.rejects(outcome, refusalOf[refusal.at]);
    await afterPendingReactions();
    assert.deepEqual(sent, ['after']);
  }),
);

void test.each(refusals, (refusal) =>
  test(`a work that catches the refusal of ${refusal.call} ${refusal.at} commits`, async () => {
    // Arrange
    const { open, sent } = transaction();

    // Act
    const value = await open.run(async (outer) => {
      await refuse(outer, refusal, (refused) =>
        assert.rejects(refused, refusalOf[refusal.at]),
      );
      await outer.query('after', []);
      return 'the value of the work';
    }, undefined);
    await open.settled();
    await open.committed('COMMIT');

    // Assert
    assert.equal(value, 'the value of the work');
    assert.deepEqual(sent, ['after']);
  }),
);

void test.each(refusals, (refusal) =>
  test(`the refusal of ${refusal.call} ${refusal.at}, which the work caught, is not the cause of a rollback: a COMMIT answered with ROLLBACK rejects with PostgresError 25P02`, async () => {
    // Arrange
    const { open } = transaction();
    await open.run(
      (outer) =>
        refuse(outer, refusal, (refused) =>
          assert.rejects(refused, refusalOf[refusal.at]),
        ),
      undefined,
    );

    // Act
    const outcome = open.committed('ROLLBACK');

    // Assert
    await assert.rejects(outcome, (error) => {
      assert.ok(error instanceof PostgresError);
      assert.equal(error.sqlState, '25P02');
      return true;
    });
  }),
);

void test.each(refusals, (refusal) =>
  test(`${refusal.call} ${refusal.at}, with a signal that already aborted, which nobody reads, rejects the transaction with the reason and is no unhandled rejection`, async () => {
    // Arrange
    const { open, sent } = transaction();
    const reason = new Error('the caller left');

    // Act: the runner fails a test that has an unhandled rejection.
    const outcome = open.run(async (outer) => {
      await refuse(
        outer,
        refusal,
        async (refused) => {
          void refused;
        },
        { signal: AbortSignal.abort(reason) },
      );
      await outer.query('after', []);
    }, undefined);

    // Assert
    await assert.rejects(outcome, (error) => error === reason);
    await afterPendingReactions();
    assert.deepEqual(sent, ['after']);
  }),
);

void test.each(
  [
    {
      first: 'on an inner transaction that ended',
      then: 'beside an inner transaction',
    },
    {
      first: 'beside an inner transaction',
      then: 'on an inner transaction that ended',
    },
  ] as const,
  ({ first, then }) =>
    test(`of two refused statements that nobody reads, one ${first} and then one ${then}, the first rejects the transaction`, async () => {
      // Arrange
      const { open } = transaction();
      const unread = async (refused: Promise<unknown>) => {
        void refused;
      };

      // Act
      const outcome = open.run(async (outer) => {
        await refuse(outer, { call: 'a statement', at: first }, unread);
        await refuse(outer, { call: 'a statement', at: then }, unread);
      }, undefined);

      // Assert
      await assert.rejects(outcome, refusalOf[first]);
    }),
);

test('a refusal that the work caught does not show that a statement before it was answered: the failure that a helper then reads after the work resolved rejects the transaction', async () => {
  // Arrange
  const answer = Promise.withResolvers<readonly PostgresRow[]>();
  const open = new OpenTransaction(() => answer.promise);
  const helpers: Promise<void>[] = [];
  const outcome = open.run(async (outer) => {
    helpers.push(
      assert.rejects(outer.query('insert', []), { message: 'not sent' }),
    );
    await assert.rejects(
      calls['an inner transaction with an isolation level'](outer),
      levelRefused,
    );
  }, undefined);
  await afterPendingReactions();

  // Act
  answer.reject(new TypeError('not sent'));

  // Assert
  await assert.rejects(outcome, { message: 'not sent' });
  await Promise.all(helpers);
});

void test.each(
  [
    'an inner transaction',
    'an inner transaction with an isolation level',
  ] as const,
  (call) =>
    test(`${call} that a helper opens after the work resolved, and that nobody reads, rejects the transaction and is no unhandled rejection`, async () => {
      // Arrange
      const { open, sent } = transaction();
      const helpers: Promise<void>[] = [];

      // Act: the runner fails a test that has an unhandled rejection.
      const outcome = open.run(async (view) => {
        const help = async () => {
          for (let reaction = 0; reaction < 100; reaction += 1)
            await Promise.resolve();
          void calls[call](view);
        };
        helpers.push(help());
      }, undefined);

      // Assert
      await assert.rejects(outcome, closed);
      await Promise.all(helpers);
      await afterPendingReactions();
      assert.deepEqual(sent, []);
    }),
);

test('a statement and a second inner transaction beside an inner one, with a signal that already aborted, reject with its reason', async () => {
  // Arrange
  const { open } = transaction();
  const reason = new Error('the caller left');
  const gate = new Latch();

  // Act and assert
  await open.run(async (outer) => {
    const first = outer.transaction(() => gate.wait());
    await assert.rejects(
      outer.query('beside', [], { signal: AbortSignal.abort(reason) }),
      (error) => error === reason,
    );
    await assert.rejects(
      outer.transaction(async () => {}, {
        signal: AbortSignal.abort(reason),
      }),
      (error) => error === reason,
    );
    gate.open();
    await first;
  }, undefined);
});

/**
 * Runs a script over `OpenTransaction`, and rejects with its unhandled
 * rejection. The script runs in a worker, since node:test fails a test on any
 * unhandled rejection of its own process.
 */
async function runInWorker(script: string): Promise<void> {
  const module = new URL('./open-transaction.ts', import.meta.url).href;
  await using worker = new Worker(
    `import(${JSON.stringify(module)}).then(async ({ OpenTransaction }) => { ${script} });`,
    { eval: true },
  );
  await once(worker, 'exit');
}

void test.each(
  [
    {
      call: 'a statement after the end',
      message: closed.message,
      script: `
        const open = new OpenTransaction(async () => []);
        const views = [];
        await open.run(async (view) => { views.push(view); }, undefined);
        void views[0].query('late', []);`,
    },
    {
      call: 'an inner transaction after the end',
      message: closed.message,
      script: `
        const open = new OpenTransaction(async () => []);
        const views = [];
        await open.run(async (view) => { views.push(view); }, undefined);
        void views[0].transaction(async () => {});`,
    },
    {
      call: 'an inner transaction with an isolation level after the end',
      message: closed.message,
      script: `
        const open = new OpenTransaction(async () => []);
        const views = [];
        await open.run(async (view) => { views.push(view); }, undefined);
        void views[0].transaction(async () => {}, { isolationLevel: 'serializable' });`,
    },
    {
      call: 'a statement that its own signal withdrew after the decision to commit',
      message: 'the caller left',
      script: `
        const controller = new AbortController();
        const answer = Promise.withResolvers();
        const open = new OpenTransaction(() => answer.promise);
        await open.run(async (view) => { void view.query('insert', [], { signal: controller.signal }); }, undefined);
        controller.abort(new Error('the caller left'));
        answer.reject(new Error('withdrawn'));
        await open.committed('COMMIT');`,
    },
  ],
  ({ call, message, script }) =>
    test(`the failure of ${call}, which nobody reads, is an unhandled rejection`, async () => {
      // Act
      const run = runInWorker(script);

      // Assert
      await assert.rejects(run, { message });
    }),
);
