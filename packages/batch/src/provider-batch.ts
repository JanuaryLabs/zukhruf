import { hash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  APICallError,
  type Experimental_BatchStatus,
  experimental_getBatchResults as getBatchResults,
  experimental_getBatchStatus as getBatchStatus,
  experimental_startBatch as startBatch,
} from 'ai';
import { z } from 'zod';

import { type WallClock, delay } from '@zukhruf/async';

import {
  type Attempt,
  type BatchItem,
  Ended,
  type RequestCounts,
  Running,
  type Sent,
  Stalled,
} from './attempt.ts';
import { countedEstimate, freeEstimate, sum } from './batch-estimates.ts';
import { BatchMismatchError } from './batch-mismatch-error.ts';
import type {
  Batch,
  BatchEstimate,
  BatchOptions,
  BatchResult,
  ModelRequest,
  TokenCounter,
} from './batch.ts';
import { ModelPrices, noUsage } from './model-prices.ts';
import type { Route } from './route.ts';
import type { Refusal, Sending } from './sending.ts';

// A result of a provider batch, with the route whose batch answered it and
// the model that batch sent the request to: the request's own model, or else
// the route's (ADR 0007).
export type RoutedResult = BatchResult & {
  readonly route: Route;
  readonly model: string;
};

// What a send tells its caller while it waits (#9062: a stalled batch must
// not keep a caller waiting with no sign): an attempt started on a route,
// the status of a running or stalled attempt at each poll, with the time
// since its completed count last rose, an attempt that stalled and the batch
// of its successor, and an attempt that ended.
export type BatchProgress =
  | {
      readonly kind: 'started';
      readonly route: Route;
      readonly batch: string;
      readonly requests: number;
    }
  | {
      readonly kind: 'status';
      readonly route: Route;
      readonly batch: string;
      readonly counts: RequestCounts | undefined;
      readonly sinceProgress: number;
    }
  | {
      readonly kind: 'stalled';
      readonly route: Route;
      readonly batch: string;
      readonly counts: RequestCounts | undefined;
      readonly successor: string;
    }
  | {
      readonly kind: 'ended';
      readonly route: Route;
      readonly batch: string;
      readonly status: Experimental_BatchStatus;
    }
  | {
      readonly kind: 'refused';
      readonly route: Route;
      readonly error: APICallError;
    };

// Sends the requests through a provider's batch API (Anthropic's Message
// Batches, OpenAI's or OpenRouter's Batch API) at its batch price, waits
// until the batch ends, and gives one result for each request. sending holds
// the routes, each a batch API with its model: WaitForEnd waits for the
// provider's own end, and Failover starts the next route when an attempt
// stalls, and races the two (ADR 0012). Every attempt is saved to reference
// with the sha256 of the requests it holds as its route filled them, so a
// rerun after a crash reattaches to each and pays nothing twice; the file is
// deleted once every result was given.
export class ProviderBatch implements Batch {
  readonly #sending: Sending;
  readonly #prices = new ModelPrices({ processing: 'batch' });
  readonly #reference: string;
  readonly #interval: number;
  readonly #clock: WallClock;
  readonly #progress: (progress: BatchProgress) => void;

  constructor({
    sending,
    reference,
    interval,
    clock,
    progress,
  }: {
    readonly sending: Sending;
    readonly reference: string;
    readonly interval: number;
    readonly clock: WallClock;
    readonly progress: (progress: BatchProgress) => void;
  }) {
    this.#sending = sending;
    this.#reference = reference;
    this.#interval = interval;
    this.#clock = clock;
    this.#progress = progress;
  }

  async *send({
    requests,
    output,
    signal,
  }: BatchOptions): AsyncIterable<RoutedResult> {
    // startBatch refuses an empty list, and an empty send has nothing to pay
    // for or to resume, so it touches neither the provider nor the file.
    if (requests.length === 0) return;
    const lanes = this.#lanes(requests);
    const format = await output.responseFormat;
    const all = new Set(requests.map(({ id }) => id));
    // The AI SDK names the signal `abortSignal`.
    const abort = signal === undefined ? {} : { abortSignal: signal };
    const now = () => this.#clock.performance.now();
    // The refusals of this send, in route order: a route is started at most
    // once, and only after the routes before it.
    const refusals: Refusal[] = [];
    // Whether every route after the newest attempt's refused its start, so
    // no route follows the live attempts: they are waited for to their end.
    let exhausted = false;
    // Starts ids on lane, or, when its provider refuses the start (#9138),
    // says so and starts them on the next lane at once. A refused start has
    // no batch, so nothing is paid or saved for it. Once the last lane
    // refused too, it gives that refusal, and gone() decides what follows.
    const start = async (
      lane: Lane,
      ids: ReadonlySet<string>,
    ): Promise<Running | Refusal> => {
      const sent = lane.requests.filter(({ id }) => ids.has(id));
      try {
        const started = await startBatch({
          provider: lane.route.api,
          requests: sent,
          output,
          ...abort,
        });
        const { version, id, provider } = started;
        return new Running(
          {
            route: lane.route,
            index: lane.index,
            batch: { version, id, provider },
            ids,
            sha256: sha256(sent, format),
          },
          started.requestCounts,
          now(),
        );
      } catch (error) {
        // An answer of the provider is a refusal; an abort or a request
        // that the AI SDK cannot build is not, and fails on every route.
        if (!APICallError.isInstance(error)) throw error;
        const refusal = { route: lane.route, error };
        const next = lanes[lane.index + 1];
        if (next === undefined) return refusal;
        refusals.push(refusal);
        this.#progress({ kind: 'refused', ...refusal });
        return start(next, ids);
      }
    };
    // The last route refused: a send with no live attempt rejects with the
    // error that the sending gives for its refusals; one with a live attempt
    // says so and waits for its live attempts, as on the last route.
    const gone = (last: Refusal): void => {
      if (!attempts.some(({ state }) => state !== 'ended'))
        throw this.#sending.refused(last, refusals);
      refusals.push(last);
      this.#progress({ kind: 'refused', ...last });
      exhausted = true;
    };
    const read = (sent: Sent) =>
      async function* (): AsyncIterable<BatchItem> {
        for await (const item of getBatchResults({
          provider: sent.route.api,
          batch: sent.batch,
          output,
          ...abort,
        })) {
          // Only text requests were sent, so no other item comes back.
          if (item.type !== 'text')
            throw new TypeError(
              `Batch ${sent.batch.id} gave a ${item.type} result for request ${item.id}`,
            );
          yield item;
        }
      };

    const saved = await this.#saved();
    const attempts: Attempt[] =
      saved === undefined ? [] : [...this.#attached(saved, lanes, format, all)];
    if (attempts.length === 0) {
      const running = await start(lanes[0], all);
      if (!(running instanceof Running))
        throw this.#sending.refused(running, refusals);
      attempts.push(running);
      await this.#save(attempts);
      this.#started(running);
    }
    // The lane after the newest attempt's: attempts start in route order,
    // and a route that refused its start has none (#9138). None follows once
    // every route left refused.
    const following = () => {
      const newest = attempts.at(-1);
      // A send holds an attempt from its start, started or attached above.
      if (newest === undefined) throw new TypeError('The send has no attempt');
      return {
        newest,
        after: exhausted ? undefined : lanes[newest.sent.index + 1],
      };
    };
    // Each id is given once: the first answer wins. An id whose batch ended
    // with no answer for it (expired, cancelled or no row) keeps that
    // non-answer until another attempt answers it.
    const answered = new Set<string>();
    const unanswered = new Map<string, RoutedResult>();
    for (;;) {
      for (const [index, attempt] of attempts.entries()) {
        // Once every id has an answer, no other batch is checked or read.
        if (answered.size === all.size) break;
        if (attempt.state === 'ended') continue;
        const { route, batch } = attempt.sent;
        const status = await getBatchStatus({
          provider: route.api,
          batch,
          ...abort,
        });
        if (status.status === 'pending') {
          const polled = attempt.polled(status.requestCounts, now());
          attempts[index] = polled;
          this.#progress({
            kind: 'status',
            route,
            batch: batch.id,
            counts: polled.counts,
            sinceProgress: now() - polled.progressedAt,
          });
          continue;
        }
        const ended = new Ended(attempt.sent, status, read(attempt.sent));
        attempts[index] = ended;
        this.#progress({ kind: 'ended', route, batch: batch.id, status });
        // Every attempt was started or attached on a lane of these routes.
        const lane = lanes[attempt.sent.index];
        if (lane === undefined)
          throw new TypeError(
            `Batch ${batch.id} ran on route ${attempt.sent.index}, which the sending does not have`,
          );
        const seen = new Set<string>();
        for await (const item of ended.results()) {
          if (!ended.sent.ids.has(item.id))
            throw new TypeError(
              `Batch ${batch.id} gave a result for ${item.id}, which it was not sent`,
            );
          seen.add(item.id);
          if (answered.has(item.id)) continue;
          if (item.status === 'cancelled' || item.status === 'expired') {
            unanswered.set(item.id, this.#routed(item, lane));
            continue;
          }
          answered.add(item.id);
          unanswered.delete(item.id);
          yield this.#routed(item, lane);
        }
        for (const id of ended.sent.ids)
          if (!seen.has(id) && !answered.has(id))
            unanswered.set(id, missing(id, ended, model(lane, id)));
      }
      if (answered.size === all.size) break;
      // The ids with no answer that no attempt of these states holds.
      const unheld = (...states: Attempt['state'][]) =>
        [...unanswered].filter(
          ([id]) =>
            !attempts.some(
              (attempt) =>
                states.includes(attempt.state) && attempt.sent.ids.has(id),
            ),
        );
      // While a route is left, the ids that no running attempt holds go to
      // it: a stalled attempt races on but holds nothing back. On the last
      // route, an id comes back as its non-answer once no running or stalled
      // attempt can still answer it.
      const next = following().after;
      if (next === undefined)
        for (const [id, result] of unheld('running', 'stalled')) {
          answered.add(id);
          unanswered.delete(id);
          yield result;
        }
      else {
        const orphans = unheld('running');
        if (orphans.length > 0) {
          const running = await start(next, new Set(orphans.map(([id]) => id)));
          if (running instanceof Running) {
            attempts.push(running);
            await this.#save(attempts);
            this.#started(running);
          } else gone(running);
        }
      }
      if (answered.size === all.size) break;
      // Only the newest attempt can stall, and only while a route follows it.
      const { newest, after } = following();
      if (
        newest.state === 'running' &&
        after !== undefined &&
        this.#sending.stalled(newest, now())
      ) {
        const successor = await start(after, all.difference(answered));
        if (successor instanceof Running) {
          attempts[attempts.length - 1] = newest.stalled(
            new Date(this.#clock.Date.now()).toISOString(),
            successor.sent,
          );
          attempts.push(successor);
          await this.#save(attempts);
          this.#progress({
            kind: 'stalled',
            route: newest.sent.route,
            batch: newest.sent.batch.id,
            counts: newest.counts,
            successor: successor.sent.batch.id,
          });
          this.#started(successor);
        } else gone(successor);
      }
      await delay(this.#interval, { clock: this.#clock, signal });
    }
    await rm(this.#reference);
  }

  // What send would pay for the same options, before it pays (ADR 0010): the
  // same filled requests and price lookup, then nothing new for saved
  // attempts of these requests, or else their count on each route. low is
  // the first route alone; high is every route running every request, which
  // a failover through all of them pays (ADR 0012).
  async estimate({
    requests,
    output,
    signal,
  }: BatchOptions): Promise<BatchEstimate> {
    // An empty send pays nothing and reads no file (ADR 0008).
    if (requests.length === 0)
      return freeEstimate({ requests: 0, attempts: 0 });
    const lanes = this.#lanes(requests);
    const saved = await this.#saved();
    if (saved !== undefined) {
      // The same check as a send's attach, so a file that send refuses
      // is refused here too.
      this.#attached(
        saved,
        lanes,
        await output.responseFormat,
        new Set(requests.map(({ id }) => id)),
      );
      return { status: 'resumed', requests: requests.length };
    }
    const countable = counted(lanes);
    if (countable === undefined)
      return {
        status: 'uncounted',
        requests: requests.length,
        attempts: lanes.length,
      };
    const count = ({ lane, counter }: CountedLane) =>
      countedEstimate({
        counter,
        prices: this.#prices,
        requests: lane.requests.length,
        priced: lane.requests.map((request) => ({
          request,
          provider: lane.route.api.provider,
          model: request.model,
        })),
        output,
        signal,
      });
    const [head, ...tail] = countable;
    const first = await count(head);
    let high = first.cost.high;
    for (const lane of tail) high = sum(high, (await count(lane)).cost.high);
    return {
      ...first,
      attempts: lanes.length,
      cost: { low: first.cost.low, high },
    };
  }

  // The requests as each route sends them, in the sending's order. The
  // lookup of each model's price at zero usage is the real lookup and costs
  // nothing; the batch is what costs. So a model with no price on any route
  // stops a send before a batch starts or a file is written.
  #lanes(requests: BatchOptions['requests']): readonly [Lane, ...Lane[]] {
    const [head, ...tail] = this.#sending.routes;
    const lane = (route: Route, index: number): Lane => {
      const filled = requests.map((request) => route.request(request));
      for (const model of new Set(filled.map(({ model }) => model)))
        this.#prices.cost({
          provider: route.api.provider,
          model,
          usage: noUsage,
        });
      return {
        route,
        index,
        requests: filled,
        models: new Map(filled.map(({ id, model }) => [id, model])),
      };
    };
    return [lane(head, 0), ...tail.map((route, i) => lane(route, i + 1))];
  }

  // The saved attempts, each checked against the route it names: a route
  // the sending does not have or that does not follow the route of the
  // attempt before it, ids that are not these requests (the first attempt
  // holds them all), a sha256 of other requests, or a stalled attempt with
  // no successor is a file for another send. A route may be skipped: one
  // that refused its start has no attempt (#9138). A resumed attempt's
  // stall clock starts again at the attach: the file keeps no time of
  // progress (ADR 0012).
  #attached(
    saved: Saved,
    lanes: readonly Lane[],
    format: Format,
    all: ReadonlySet<string>,
  ): readonly (Running | Stalled)[] {
    const attached = saved.attempts.map((entry, index) => {
      const lane = lanes[entry.route];
      const ids = new Set(entry.ids);
      const previous = saved.attempts[index - 1];
      if (
        lane === undefined ||
        (previous === undefined
          ? ids.size !== all.size
          : entry.route <= previous.route) ||
        !ids.isSubsetOf(all) ||
        sha256(
          lane.requests.filter(({ id }) => ids.has(id)),
          format,
        ) !== entry.sha256
      )
        throw new BatchMismatchError(this.#reference);
      const sent: Sent = {
        route: lane.route,
        index: lane.index,
        batch: entry.batch,
        ids,
        sha256: entry.sha256,
      };
      return { sent, entry };
    });
    const now = this.#clock.performance.now();
    return attached.map(({ sent, entry }, index) => {
      if (!('stalledAt' in entry)) return new Running(sent, undefined, now);
      const successor = attached[index + 1];
      if (successor === undefined)
        throw new BatchMismatchError(this.#reference);
      return new Stalled(sent, undefined, now, entry.stalledAt, successor.sent);
    });
  }

  // Said once the attempt is saved, so a crash after it loses no batch.
  #started({ sent }: Running): void {
    this.#progress({
      kind: 'started',
      route: sent.route,
      batch: sent.batch.id,
      requests: sent.ids.size,
    });
  }

  async #save(attempts: readonly Attempt[]): Promise<void> {
    const entries = attempts.map((attempt) => ({
      route: attempt.sent.index,
      batch: attempt.sent.batch,
      ids: [...attempt.sent.ids],
      sha256: attempt.sent.sha256,
      ...(attempt.state === 'stalled' ? { stalledAt: attempt.at } : {}),
    }));
    await mkdir(dirname(this.#reference), { recursive: true });
    await writeFile(
      this.#reference,
      `${JSON.stringify({ attempts: entries }, undefined, 2)}\n`,
    );
  }

  async #saved(): Promise<Saved | undefined> {
    try {
      return saved.parse(JSON.parse(await readFile(this.#reference, 'utf8')));
    } catch (error) {
      if (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
        return undefined;
      throw error;
    }
  }

  // An item with its lane's route and the model its request was sent to,
  // and a succeeded one with its cost at the batch price of the route's
  // provider and that model (ADR 0009).
  #routed(item: BatchItem, lane: Lane): RoutedResult {
    const sent = model(lane, item.id);
    if (item.status !== 'succeeded')
      return { ...item, route: lane.route, model: sent };
    return {
      ...item,
      route: lane.route,
      model: sent,
      cost: this.#prices.cost({
        provider: lane.route.api.provider,
        model: sent,
        usage: item.usage,
      }),
    };
  }
}

// The requests as one route fills them, and the model of each.
type Lane = {
  readonly route: Route;
  readonly index: number;
  readonly requests: readonly ModelRequest[];
  readonly models: ReadonlyMap<string, string>;
};

type CountedLane = { readonly lane: Lane; readonly counter: TokenCounter };

// Each lane with its route's counter, or nothing when a route has none: a
// route that cannot be counted leaves the whole send uncounted.
function counted(
  lanes: readonly [Lane, ...Lane[]],
): readonly [CountedLane, ...CountedLane[]] | undefined {
  const [head, ...tail] = lanes;
  if (head.route.counter === undefined) return undefined;
  const rest: CountedLane[] = [];
  for (const lane of tail) {
    if (lane.route.counter === undefined) return undefined;
    rest.push({ lane, counter: lane.route.counter });
  }
  return [{ lane: head, counter: head.route.counter }, ...rest];
}

// The model that a lane sends the request of id to. A lane holds every
// request of the send, so only an id that was never sent has none.
function model(lane: Lane, id: string): string {
  const sent = lane.models.get(id);
  if (sent === undefined)
    throw new TypeError(
      `A batch on route ${lane.index} gave a result for ${id}, which it was not sent`,
    );
  return sent;
}

// A failed result for a request that an ended batch gave no row for.
function missing(
  id: string,
  { sent, status }: Ended,
  model: string,
): RoutedResult {
  const raw = status.rawStatus === undefined ? '' : ` (${status.rawStatus})`;
  const reason = status.error === undefined ? '' : `: ${status.error.message}`;
  return {
    type: 'text',
    id,
    status: 'failed',
    route: sent.route,
    model,
    error: {
      message: `Batch ${sent.batch.id} ended as ${status.status}${raw} with no result for request ${id}${reason}`,
    },
  };
}

type Format = Awaited<BatchOptions['output']['responseFormat']>;

// The SHA-256 that a saved attempt carries (ADR 0012): of the requests it
// sent, as its route filled them, and the output's response format.
function sha256(requests: readonly ModelRequest[], format: Format): string {
  return hash('sha256', JSON.stringify({ requests, format }));
}

const entry = z.object({
  route: z.int().nonnegative(),
  batch: z.object({
    version: z.literal(2),
    id: z.string(),
    provider: z.string(),
  }),
  ids: z.array(z.string()).min(1),
  sha256: z.string(),
});

const saved = z.object({
  attempts: z
    .array(
      z.union([
        entry.extend({ stalledAt: z.string() }).strict(),
        entry.strict(),
      ]),
    )
    .min(1),
});

type Saved = z.infer<typeof saved>;
