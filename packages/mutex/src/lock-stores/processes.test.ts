import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { Mutex } from '../mutex/mutex.ts';
import {
  holderSource,
  skipperBody,
  storeIn,
} from '../testing/contract/peers.ts';
import type {
  Host,
  SharedByProcesses,
  StoreModule,
  Subject,
} from '../testing/contract/subject.ts';
import { roundsFor } from '../testing/contract/window.ts';
import { hold } from '../testing/hold.ts';
import { modesUrl, mutexUrl } from '../testing/module-urls.ts';
import { strictlyIncreases } from '../testing/strictly-increases.ts';
import * as dockerEngine from '../testing/subjects/docker-engine.ts';
import * as ipc from '../testing/subjects/ipc.ts';
import * as lockFile from '../testing/subjects/lock-file.ts';
import * as mariadb from '../testing/subjects/mariadb.ts';
import * as mysql from '../testing/subjects/mysql.ts';
import * as postgres from '../testing/subjects/postgres.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as sqlite from '../testing/subjects/sqlite.ts';
import * as sqlserver from '../testing/subjects/sqlserver.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';

/** Source of a child that builds the store of `module` over `location`, with its own `name` and `mutex` in scope. */
const workerPrelude = (module: StoreModule, location: string) => `
			import { Mutex } from ${JSON.stringify(mutexUrl.href)};

			const name = process.argv[1];
			const mutex = new Mutex(${storeIn(module, location)});
		`;

/** A store that looks for a holder with its own record or lease. */
function holderChecks<H extends Host>(
  store: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Holder check across processes with ${store.name}`,
    { todo: store.todo },
    () => {
      test('a look sees a holder in another process, and no holder once that process is killed', async (t) => {
        // Arrange: another process holds the key and never lets it go.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        // The holder process must enter its task.
        await using holder = await new NodeCommand(
          holderSource(sharing.module, fixture.location),
          { name: 'holder', env: process.env, clock: globalThis },
        ).start({
          ready: { message: 'entered' },
          admit: (child) => sharing.admit(host, child),
          signal: t.signal,
        });
        const mutex = new Mutex(host.store);

        // Act
        const whileAlive = await mutex.isHeld('report:daily');
        holder.process.signal('SIGKILL');
        await holder.process.ended;

        // Assert: the store sees the end of the holder some time after its process closed.
        assert.equal(whileAlive, true);
        await waitFor(
          async () => assert.equal(await mutex.isHeld('report:daily'), false),
          { signal: t.signal },
        );
      });
    },
  );
}

/** A store that frees the key of a killed holder in its own way. */
function killedHolders<H extends Host>(
  store: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Cross-process mutex with ${store.name}`,
    { todo: store.todo },
    () => {
      test('a holder process killed while holding a key does not block the next caller', async (t) => {
        // Arrange: another process enters the callback and never leaves it.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        // The holder process must enter its callback.
        await using holder = await new NodeCommand(
          `
						${workerPrelude(sharing.module, fixture.location)}
						setInterval(() => {}, 1000);
						await mutex.acquire('product:42', async () => {
							process.send({ type: 'entered' });
							await new Promise(() => {});
						});
					`,
          { name: 'holder', env: process.env, clock: globalThis },
        ).start({
          ready: { message: 'entered' },
          admit: (child) => sharing.admit(host, child),
          signal: t.signal,
        });
        const mutex = new Mutex(host.store);

        // Act: the holder dies without releasing, then this process asks for the same key.
        holder.process.signal('SIGKILL');
        await holder.process.ended;
        const acquired = await mutex.acquire('product:42', async () => true, {
          signal: t.signal,
        });

        // Assert: the dead holder's lock is recovered instead of blocking forever.
        assert.equal(acquired, true);
      });
    },
  );
}

/** A store whose child processes share its locks. */
function sharedCounters<H extends Host>(
  store: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Cross-process mutex with ${store.name}`,
    { todo: store.todo },
    () => {
      test('four processes incrementing a shared counter never lose an update', async (t) => {
        // Arrange: each increment reads, yields, then writes, so any overlap loses an update.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        await using journals = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        const counter = join(journals.path, 'counter');
        const tokenJournal = join(journals.path, 'tokens.log');
        await writeFile(counter, '0');
        // The processes start their rounds together, after each took a grant:
        // with no exclusion, their first rounds overlap, however few rounds
        // there are.
        const increments = roundsFor(store, 25);
        const source = `
					import { appendFile, readFile, writeFile } from 'node:fs/promises';
					import { setImmediate as nextTurn } from 'node:timers/promises';
					${workerPrelude(sharing.module, fixture.location)}
					const counter = ${JSON.stringify(counter)};

					await mutex.acquire('warm-up', async () => {});
					process.send({ type: 'ready' });
					await new Promise((go) => process.once('message', go));
					for (let i = 0; i < ${increments}; i++) {
						await mutex.acquire('product:42', async (lease) => {
							await appendFile(${JSON.stringify(tokenJournal)}, lease.token + '\\n');
							const value = Number(await readFile(counter, 'utf8'));
							await nextTurn();
							await writeFile(counter, String(value + 1));
						});
					}
					process.exit(0);
				`;

        // Act: all processes contend for the same key at once.
        await using workers = new AsyncDisposableStack();
        const processes = await Promise.all(
          ['a', 'b', 'c', 'd'].map(async (name) =>
            workers.use(
              await new NodeCommand(source, {
                name,
                env: process.env,
                clock: globalThis,
              }).start({
                ready: { message: 'ready' },
                admit: (child) => sharing.admit(host, child),
                signal: t.signal,
              }),
            ),
          ),
        );
        for (const worker of processes) worker.send({ type: 'go' });
        const ends = await Promise.all(
          processes.map((worker) => worker.process.ended),
        );

        // Assert: every increment ran exclusively, so none was overwritten.
        assert.deepEqual(
          ends,
          processes.map(() => ({ exitCode: 0 })),
          `Every worker process must exit successfully.\n${processes.map((worker) => worker.process.stderrTail()).join('')}`,
        );
        assert.equal(
          await readFile(counter, 'utf8'),
          String(processes.length * increments),
          'Every increment from every process must be preserved',
        );
        const tokens = (await readFile(tokenJournal, 'utf8'))
          .trim()
          .split('\n')
          .map(BigInt);
        assert.ok(
          strictlyIncreases(tokens),
          'Fencing tokens must strictly increase in grant order across every process',
        );
      });
    },
  );
}

/** A store whose lease ends on the server's clock cannot tell a frozen holder from a dead one, so its key moves (ADR 0035). */
function frozenHolders<H extends Host>(
  store: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Cross-process mutex with ${store.name}`,
    { todo: store.todo },
    () => {
      test(
        'a waiter gets the key of a frozen holder with a higher token once the lease ended, and the holder gets LeaseLostError when it resumes',
        {
          skip:
            process.platform === 'win32'
              ? 'Windows cannot freeze a process with SIGSTOP'
              : false,
        },
        async (t) => {
          // Arrange: another process holds the key until it loses its lease.
          await using fixture = await store.fixture(process.env);
          await using host = await store.open(fixture.location);
          const mutex = new Mutex(host.store);
          const losingHolder = `
					import { once } from 'node:events';
					${workerPrelude(sharing.module, fixture.location)}
					setInterval(() => {}, 1000);
					const outcome = await mutex.acquire('product:42', async (lease) => {
						process.send({ type: 'holding', token: String(lease.token) });
						await once(lease.signal, 'abort');
					}).then(() => 'completed', (error) => error.name);
					process.send({ type: 'ended', outcome });
				`;
          await using holder = await new NodeCommand(losingHolder, {
            name: 'holder',
            env: process.env,
            clock: globalThis,
          }).start({
            ready: { message: 'holding' },
            admit: (child) => sharing.admit(host, child),
            signal: t.signal,
          });
          const holding = holder.messages.find(
            (message) => message.type === 'holding',
          );

          // Act: the holder freezes, and resumes only after this process got the key.
          using frozen = new DisposableStack();
          frozen.defer(() => {
            holder.process.signal('SIGCONT');
          });
          holder.process.signal('SIGSTOP');
          const token = await mutex.acquire(
            'product:42',
            async (lease) => lease.token.value,
            { signal: t.signal },
          );
          frozen.dispose();
          const ended = await holder.next('ended', { signal: t.signal });

          // Assert
          assert.ok(
            token > BigInt(String(holding?.token)),
            'A fenced resource can refuse the late writes of the resumed holder only when the token of the waiter is higher',
          );
          assert.equal(
            ended.outcome,
            'LeaseLostError',
            'The resumed holder must learn that it lost its key',
          );
        },
      );
    },
  );
}

/** A store with its own try and its own wait for the key of another process. */
function skipsAndCancels<H extends Host>(
  store: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Acquire modes across processes with ${store.name}`,
    { todo: store.todo },
    () => {
      test('a process that skips or cancels while another process holds gets no key, and leaves the key free', async (t) => {
        // Arrange: this process holds the key; a child (kept alive) tries to skip.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const holder = await hold(mutex, 'report:daily');
        // The child must report.
        await using child = await new NodeCommand(
          `
					import { Mutex } from ${JSON.stringify(mutexUrl.href)};
					import { Modes } from ${JSON.stringify(modesUrl.href)};
					setInterval(() => {}, 1000);
					const mutex = new Mutex(${storeIn(sharing.module, fixture.location)});
					const report = (message) => process.send(message);
					${skipperBody}
				`,
          { name: 'skipper', env: process.env, clock: globalThis },
        ).start({
          ready: { message: 'results' },
          admit: (child) => sharing.admit(host, child),
          signal: t.signal,
        });

        // Act
        await holder.release();

        // Assert: both skips gave up, the wait was cancelled, and no grant was left with the child.
        const results = child.messages.find(
          (message) => message.type === 'results',
        );
        assert.deepEqual(
          {
            atOnce: results?.atOnce,
            afterLimit: results?.afterLimit,
            cancelled: results?.cancelled,
          },
          {
            atOnce: { acquired: false },
            afterLimit: { acquired: false },
            cancelled: 'cancelled',
          },
        );
        assert.equal(
          await mutex.acquire('report:daily', async () => 'next'),
          'next',
          'The key must be free after the holder releases it; the child that gave up must not keep it',
        );
      });
    },
  );
}

// A store is a row of the cases that its own code decides. The cases of
// LockFileStore and TicketQueueFileStore for busy processes are in
// presence.test.ts, and those of DockerEngineStore for a killed holder, a look
// and a try in docker-engine-store.test.ts. MariadbStore shares its lock with
// MysqlStore, and its wait and its tokens have a row.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Processes', () => {
  for (const store of [lockFile, ticketQueueFile, sqlite, sqlserver])
    holderChecks(store.subject, store.sharing);
  for (const store of [
    ipc,
    lockFile,
    ticketQueueFile,
    mysql,
    postgres,
    socket,
    sqlite,
  ])
    killedHolders(store.subject, store.sharing);
  for (const store of [
    dockerEngine,
    ipc,
    mariadb,
    mysql,
    postgres,
    socket,
    sqlite,
    sqlserver,
  ])
    sharedCounters(store.subject, store.sharing);
  frozenHolders(sqlserver.subject, sqlserver.sharing);
  for (const store of [ipc, mysql, postgres, sqlite, sqlserver])
    skipsAndCancels(store.subject, store.sharing);
});
