import { appendFile } from 'node:fs/promises';

import type { Clock } from '@zukhruf/async';
import {
  Presence,
  atomicWrite,
  draftSuffixLength,
  patiently,
} from '@zukhruf/fs';

import type { FifoLockStore } from '../../mutex/lock-store.ts';
import { CallerPresence } from './caller-presence.ts';
import { Caller } from './caller.ts';
import { FileLockStore } from './file-lock-store.ts';
import { readRecord } from './record-file.ts';

/**
 * FIFO queue in one file: each waiter appends its ticket line and holds the
 * lock once its ticket is first.
 *
 * Appends are atomic (O_APPEND), and the file is only ever replaced by the
 * live head releasing or by the reclaim-lock holder evicting a gone head, so
 * two rewrites never race. A rewrite racing an append can drop that ticket;
 * its waiter notices and appends it again.
 */
export class TicketQueueFileStore
  extends FileLockStore
  implements FifoLockStore
{
  /** Each waiter appends its ticket to the queue file and holds the key once its ticket is first, so waiters are served first come (ADR 0041). */
  readonly order = 'first-come';
  /** The longer of a presence file and the draft that `atomicWrite` writes beside the record. */
  protected readonly longestSuffix = Math.max(
    CallerPresence.suffixLength,
    draftSuffixLength,
  );

  protected async lock(
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<AsyncDisposable> {
    const me = Caller.current();
    await using leaving = new AsyncDisposableStack();
    const presence = await CallerPresence.claim(path, me, this.clock);
    leaving.defer(() => leave(path, me, presence, this.clock));
    await enqueue(path, me, this.clock);
    await this.poll(() => this.#attempt(path, me), signal);
    leaving.move();
    return holding(path, me, presence, this.clock);
  }

  protected async tryLock(path: string): Promise<AsyncDisposable | undefined> {
    const head = await readHead(path, this.clock);
    if (head) await this.#evictGoneHeads(path, head);
    if ((await readTickets(path, this.clock)).length > 0) return undefined;

    const me = Caller.current();
    await using leaving = new AsyncDisposableStack();
    const presence = await CallerPresence.claim(path, me, this.clock);
    leaving.defer(() => leave(path, me, presence, this.clock));
    await enqueue(path, me, this.clock);
    // Another waiter appended at the same moment and is first.
    if ((await readHead(path, this.clock))?.id !== me.id) return undefined;
    leaving.move();
    return holding(path, me, presence, this.clock);
  }

  /** The first ticket's caller holds the key. A gone one does not, and a waiter behind it holds nothing yet. */
  protected isHeldAt(path: string): Promise<boolean> {
    return CallerPresence.isNamedCallerPresent(path, () =>
      readHead(path, this.clock),
    );
  }

  /**
   * The tickets behind the first one whose caller still runs. A waiter that
   * gave up keeps its ticket until it is evicted, but its presence has ended,
   * so it is not counted.
   */
  async waiting(key: string): Promise<number> {
    const path = await this.lookAt(key);
    const present = (await readTickets(path, this.clock)).filter(
      (ticket) =>
        Presence.check(CallerPresence.pathOf(path, ticket)) === 'present',
    );
    return Math.max(present.length - 1, 0);
  }

  async #attempt(path: string, me: Caller): Promise<true | undefined> {
    const tickets = await readTickets(path, this.clock);
    if (!tickets.some((ticket) => ticket.id === me.id)) {
      await enqueue(path, me, this.clock);
      return undefined;
    }

    const [head] = tickets;
    if (head?.id === me.id) return true;
    if (head) await this.#evictGoneHeads(path, head);
    return undefined;
  }

  /**
   * Evicts the run of gone callers at the head of the queue. Each caller is
   * found gone before the queue is read: a gone caller never writes again, so
   * a queue that still starts with it is current, and writing it back cannot
   * drop a later holder's ticket.
   */
  async #evictGoneHeads(path: string, head: Caller) {
    if (!(await isGone(path, head, this.clock))) return;
    await this.withReclaimLock(path, async () => {
      let gone = head;
      for (;;) {
        const tickets = await readTickets(path, this.clock);
        if (tickets[0]?.id !== gone.id) return;
        const rest = tickets.filter((ticket) => ticket.id !== gone.id);
        await replace(path, rest, this.clock);
        await CallerPresence.delete(
          CallerPresence.pathOf(path, gone),
          this.clock,
        );
        const [next] = rest;
        if (!next || !(await isGone(path, next, this.clock))) return;
        gone = next;
      }
    });
  }
}

/** Whether the caller at the head of the queue at `path` no longer runs. */
async function isGone(
  path: string,
  head: Caller,
  clock: Clock,
): Promise<boolean> {
  const state = await CallerPresence.judge(path, head, () =>
    readHead(path, clock),
  );
  return state === 'gone';
}

/**
 * A waiter that gives up keeps its ticket in line: only the head may rewrite
 * the queue. Its presence ends, so the ticket reads as gone and whoever finds
 * it first evicts it, together with the presence file.
 */
async function leave(
  path: string,
  me: Caller,
  presence: CallerPresence,
  clock: Clock,
) {
  using reading = new DisposableStack();
  reading.defer(() => presence.end());
  const tickets = await readTickets(path, clock);
  reading.move();
  if (tickets.some((ticket) => ticket.id === me.id)) presence.end();
  else await presence.withdraw();
}

function holding(
  path: string,
  me: Caller,
  presence: CallerPresence,
  clock: Clock,
): AsyncDisposable {
  return {
    [Symbol.asyncDispose]: () =>
      presence.releaseAfter(() => removeTicket(path, me, clock)),
  };
}

async function removeTicket(path: string, me: Caller, clock: Clock) {
  const remaining = await readTickets(path, clock);
  await replace(
    path,
    remaining.filter((ticket) => ticket.id !== me.id),
    clock,
  );
}

async function enqueue(path: string, caller: Caller, clock: Clock) {
  await patiently(() => appendFile(path, `${caller.serialize()}\n`), {
    clock,
  });
}

/** The caller of the first ticket, which holds the key while it runs. */
async function readHead(
  path: string,
  clock: Clock,
): Promise<Caller | undefined> {
  const [head] = await readTickets(path, clock);
  return head;
}

async function readTickets(path: string, clock: Clock): Promise<Caller[]> {
  const content = await readRecord(path, clock);
  if (content === undefined) return [];
  // The last segment is empty or a ticket still being appended.
  return content
    .split('\n')
    .slice(0, -1)
    .map((ticket) => Caller.parse(ticket));
}

async function replace(path: string, tickets: Caller[], clock: Clock) {
  await atomicWrite(
    path,
    tickets.map((ticket) => `${ticket.serialize()}\n`).join(''),
    { clock },
  );
}
