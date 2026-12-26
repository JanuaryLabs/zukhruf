import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import { test } from '@zukhruf/parameterized-test';

import {
  PostgresError,
  type PostgresQueryable,
  type PostgresRow,
  PostgresTransactionAlreadyClosedError,
} from './index.ts';
import { OpenTransaction } from './open-transaction.ts';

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

test('after the signal of the transaction aborted, the failures of a statement in flight and of a late one, which nobody reads, are no unhandled rejections', async () => {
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
    answer.reject(new Error('canceled'));
    await afterPendingReactions();

    // Assert
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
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
