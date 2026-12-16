import { randomUUID } from 'node:crypto';

import { RefCount, untilAborted } from '@zukhruf/async';

import {
  BindSourceNotFoundError,
  type Container,
  ContainerNotFoundError,
  ContainerNotRunningError,
  type ContainerProcess,
  Docker,
  type EngineApi,
  ImageNotFoundError,
  IncompleteOutputError,
  type OutputChunk,
} from '../index.ts';
import { EngineLease } from './engine-lease.ts';
import { TEST_LABEL } from './engine.ts';

/**
 * The run of this process: each test process is a run of its own, as in
 * @zukhruf/testing (its ADR 0048). A test labels its objects with a value
 * that starts with `<processRun>-` only once this process holds its reaper,
 * and the reaper removes the objects of those values when the process ends.
 */
export const processRun = randomUUID();

/** An official Docker CLI image, pinned (testing ADR 0020, item 10). */
const REAPER_IMAGE = 'docker:28.5.2-cli';

/** Marks the reaper of a run, with the run's id. It is not TEST_LABEL: the reaper would remove itself. */
export const REAPER_LABEL = 'dev.zukhruf.docker.reaper';

/** Marks a reaper with a value of its own, which it looks for through its socket (testing ADR 0020, item 14). */
const SELF_LABEL = 'dev.zukhruf.docker.reaper.self';

/** Marks a reaper with the source of its socket on the engine's host (testing ADR 0020, item 14). */
const SOCKET_LABEL = 'dev.zukhruf.docker.reaper.socket';

/** Marks the creator lease of a reaper (testing ADR 0033), with the run's id. */
const CREATOR_LABEL = 'dev.zukhruf.docker.reaper.creator';

/** The path of the engine's socket in a reaper, where its `docker` CLI looks by default. */
const SOCKET = '/var/run/docker.sock';

/**
 * The start of the name of an image tag of a test, `zukhruf-test-<run>:…`. A
 * tag carries no label, so the reaper finds the run's tags by their name.
 */
const TAG_PREFIX = 'zukhruf-test-';

/** The inputs of the reaper, in milliseconds where they are times (testing ADR 0020, item 4). */
const SETTINGS = {
  /** The wait after the last holder ended, before the first pass: the reconnection time of Ryuk. */
  grace: 2_000,
  /** The wait between two passes. */
  interval: 1_000,
  /** The passes after the first one. */
  passes: 5,
  /** The time limit of each request of the reaper to the engine. */
  requestTimeout: 10_000,
  /** The wait for a first holder, after a start by the engine's restart policy. */
  firstHolder: 60_000,
  /** The tries of the first hold of the process after its first one, when the reaper ends or closes while the hold starts. */
  retries: 10,
  /**
   * The time a `created` creator lease gets to start before a reaper removes
   * it (#7238). Longer than testing's 5 s: its test must make a younger lease
   * and have the reaper list it within this time, and a loaded CI runner took
   * more than 5 s from the kill to the list (CI 49833494946).
   */
  leasePatience: 30_000,
} as const;

/** The name of the reaper of the run `runId` on an engine: one reaper for each run (testing ADR 0020, item 7). */
export const reaperName = (runId: string): string =>
  `zukhruf-docker-reaper-${runId}`;

/** The lock file of the reaper: a holder holds it shared, and the reaper closes it exclusive (testing ADR 0020, item 7). */
const DOOR = '/tmp/door';

/**
 * The file of the reaper's check of its socket: `verified` when the socket
 * reaches the reaper's own engine, else the reason why not (testing ADR 0020,
 * item 14).
 */
const BIND = '/tmp/bind';

/**
 * The mark of a first holder: a holder writes it once it holds the door, so
 * a hold that ended before the reaper looked still ends the wait for a first
 * holder (testing ADR 0020, item 9).
 */
const CAME = '/tmp/came';

/**
 * The mark of a start: a restart of the engine or a kill of the reaper keeps
 * it, so a later start knows that it is not the first (testing ADR 0033).
 */
const STARTED = '/tmp/started';

/** A line here says that the creator lease of the reaper is gone (testing ADR 0033). */
const CREATOR_GONE = '/tmp/creator-gone';

/**
 * The seconds between two keep-alive bytes of a holder (root ADR 0012): the
 * keep-alive idle time and interval of Go, which the connections of Ryuk use.
 * A byte comes at the status of `timeout` at its limit: 124 from GNU
 * `timeout`, and 141 from BusyBox `timeout`, which gives the status of its
 * program, here the SIGPIPE of `head`.
 */
const KEEP_ALIVE_INTERVAL = 15;

/**
 * The exec of a holder. It waits for the check of the reaper's socket, and
 * ends with no answer when its input ends first: its owner went away (#4512).
 * BusyBox `read -t` gives 1 both at a timeout and at the end of the input, so
 * the wait reads with `head`, which a SIGPIPE from `timeout` ends with no
 * message; no owner writes to a holder. Its answer is its first line:
 * `unverified` and the reason when the socket does not reach the reaper's
 * engine, `held` once it holds the door shared and wrote the mark of a first
 * holder, then its `cat` keeps the lock until the hold ends, or `closing` when
 * the reaper closed its door.
 *
 * After `held`, the holder writes one keep-alive byte to its output each
 * KEEP_ALIVE_INTERVAL seconds while its `cat` runs (root ADR 0012). The
 * engine sends each byte to the owner, so the kernel of the engine's host
 * ends the connection of an owner that went away with no close, and `cat`
 * reads the end of its input. `cat` writes to `/dev/null`, and its fd 4 holds
 * the pipe to the writer: the writer's `head` reads the end of that pipe when
 * `cat` ends, and the writer ends. Any other status of `timeout`, such as 127
 * for a missing command, stops the writer, and `cat` still holds. The writer
 * closes the door's fd 8: only `cat` and its shell hold the lock.
 */
const HOLD = [
  'sh',
  '-c',
  `until [ -e ${BIND} ]; do timeout -s PIPE 0.05 head -c 1 > /dev/null && exit 0; done; read -r bind < ${BIND}; [ "$bind" = verified ] || { echo "unverified $bind"; exit 0; }; exec 8>>${DOOR}; flock -n -s 8 || { echo closing; exit 0; }; : > ${CAME}; echo held; cat 4>&1 > /dev/null | { while :; do timeout -s PIPE ${KEEP_ALIVE_INTERVAL} head -c 1 > /dev/null; case $? in 124|141) printf . ;; *) break ;; esac; done; } 8>&-`,
];

/**
 * The command of the reaper. Each holder is one `cat` exec that holds the
 * door shared. After the last holder ended, it waits the grace, and a holder
 * that comes back stops the countdown. Then it closes the door, removes the
 * creator leases of any run that stayed created past their patience (#7238),
 * and removes the run's objects in the order of Ryuk: containers, networks, volumes,
 * labelled images, then the run's image tags by their name, never by the id
 * of their image, which other names share. It does the re-check passes and
 * removes itself.
 */
function script(): string {
  return `
set -u
exec 9>>${DOOR}
# A restart by the engine keeps the files of the last start: a mark of a first
# holder would end the wait for one at once, and an old check of the socket
# would answer a holder before this start checked it (#4508).
rm -f ${CAME} ${BIND}
tick=0.05
# Milliseconds since boot. Not %d: BusyBox awk caps it at 2^31 - 1 ms, which
# an engine host passes after 24.8 days of uptime; the shell's arithmetic is
# 64-bit.
now() { awk '{ printf "%.0f", $1 * 1000 }' /proc/uptime; }
holders() { pgrep -x cat | wc -l; }
seconds() { awk -v ms="$1" 'BEGIN { print ms / 1000 }'; }
limit=$(seconds "$REAPER_REQUEST_TIMEOUT")
# Runs a call to the engine within the request time limit: BusyBox timeout
# kills a call that hangs, and the call fails with the status 137.
once() { timeout -s KILL "$limit" "$@"; }
# Waits $1 ms. Fails when a holder comes. It counts the cat processes and
# never tries the lock: a try would refuse a holder that comes in that moment.
quiet() {
  end=$(($(now) + $1))
  while [ "$(now)" -lt "$end" ]; do
    [ "$(holders)" -gt 0 ] && return 1
    sleep $tick
  done
  [ "$(holders)" -eq 0 ]
}
# The ids of the rows "<id> <value>" whose value belongs to the run: it starts
# with "$REAPER_RUN-". A label filter matches a whole value or any value, never
# a prefix.
mine() { awk -v run="$REAPER_RUN-" 'index($2, run) == 1 { print $1 }'; }
# Each kind is removed apart, so a removal that fails leaves the other kinds to
# this pass, and its own objects to the next pass.
containers() {
  ids=$(once docker ps -a --no-trunc --filter "label=${TEST_LABEL}" --format '{{.ID}} {{.Label "${TEST_LABEL}"}}' | mine)
  [ -z "$ids" ] || once docker rm -f -v $ids >/dev/null
}
networks() {
  ids=$(once docker network ls --no-trunc --filter "label=${TEST_LABEL}" --format '{{.ID}} {{.Label "${TEST_LABEL}"}}' | mine)
  [ -z "$ids" ] || once docker network rm $ids >/dev/null
}
volumes() {
  names=$(once docker volume ls --filter "label=${TEST_LABEL}" --format '{{.Name}} {{.Label "${TEST_LABEL}"}}' | mine)
  [ -z "$names" ] || once docker volume rm -f $names >/dev/null
}
# The list of images has no label column, so an inspect reads the label of
# each image that has the key.
images() {
  listed=$(once docker image ls -a -q --no-trunc --filter "label=${TEST_LABEL}" | sort -u)
  [ -n "$listed" ] || return 0
  ids=$(once docker image inspect -f '{{.Id}} {{index .Config.Labels "${TEST_LABEL}"}}' $listed 2>/dev/null | mine)
  [ -z "$ids" ] || once docker image rm -f $ids >/dev/null
}
# A tag names an image that other names share, such as hello-world: the
# removal of the name only unties it.
tags() {
  names=$(once docker image ls --filter "reference=${TAG_PREFIX}$REAPER_RUN-*" --format '{{.Repository}}:{{.Tag}}')
  [ -z "$names" ] || once docker image rm $names >/dev/null
}
# Removes each creator lease, of any run, that stayed created for longer than
# REAPER_LEASE_PATIENCE (testing ADR 0033, #7238): its process died between
# the create and the start, before it created its run's reaper, so no reaper
# of that run ever removes it. With no -f: the engine lets only one of this
# removal and the start of the lease succeed, and a creator whose start lost
# takes a new lease. The list gives the time of each create in UTC.
abandoned() {
  stale=$(once docker ps -a --no-trunc --filter "label=${CREATOR_LABEL}" --filter status=created --format '{{.ID}} {{.CreatedAt}}') || return 0
  echo "$stale" | while read -r id day time rest; do
    [ -n "$id" ] || continue
    born=$(date -u -D '%Y-%m-%d %H:%M:%S' -d "$day $time" +%s) || continue
    # Whole seconds: the age is at most 1 s more than it reads.
    [ $((($(date -u +%s) - born - 1) * 1000)) -gt "$REAPER_LEASE_PATIENCE" ] || continue
    once docker rm "$id" >/dev/null 2>&1
  done
}
pass() {
  containers
  networks
  volumes
  images
  tags
}

# Looks through the socket for this reaper, by the value of its own label
# (testing ADR 0020, item 14). A socket that does not answer, or that reaches
# another engine, is not the socket of this reaper's engine. Then the reaper
# removes nothing: it writes why, for a holder to read, and waits for that
# holder to remove it.
if found=$(once docker ps -a -q --filter "label=${SELF_LABEL}=$REAPER_SELF" 2>&1); then
  if [ -n "$found" ]; then bind=verified; else bind="the socket reaches an engine that does not run this reaper"; fi
else
  reason=$(echo "$found" | tail -n 1)
  bind="the socket does not answer: \${reason:-no answer within $REAPER_REQUEST_TIMEOUT ms}"
fi
echo "$bind" > ${BIND}.new && mv ${BIND}.new ${BIND}
if [ "$bind" != verified ]; then
  sleep "$(seconds $((REAPER_FIRST_HOLDER + REAPER_REQUEST_TIMEOUT)))"
  exit 1
fi
# The engine starts the reaper again after a restart of the engine or a kill
# of the reaper (#4508). Only now: a reaper whose socket does not reach its
# engine ends with exit 1 and must not start again.
once docker update --restart unless-stopped "$found" >/dev/null

# The first start waits for its first hold until a hold comes or the creator
# lease of the process that created it is gone (testing ADR 0033): the engine
# removes that lease when the process ends. The watch starts at $since, before
# the look, so a removal between the two is not lost, as a Kubernetes informer
# lists and then watches. The watch and the look both append to the mark. A
# start after a restart of the engine or a kill of the reaper finds the mark
# of an earlier start, and keeps its wait for a first holder (#4508).
if [ -e ${STARTED} ]; then
  first=$(($(now) + REAPER_FIRST_HOLDER))
  until [ "$(holders)" -gt 0 ] || [ -e ${CAME} ] || [ "$(now)" -ge "$first" ]; do sleep $tick; done
else
  : > ${STARTED}
  since=$(date +%s)
  docker events --since "$since" --filter "container=$REAPER_CREATOR" --filter event=destroy --format x >> ${CREATOR_GONE} 2>/dev/null &
  watcher=$!
  [ "$(once docker inspect -f '{{.State.Status}}' "$REAPER_CREATOR" 2>/dev/null)" = running ] || echo x >> ${CREATOR_GONE}
  until [ "$(holders)" -gt 0 ] || [ -e ${CAME} ] || [ -s ${CREATOR_GONE} ]; do sleep $tick; done
  kill "$watcher" 2>/dev/null
fi
while :; do
  while [ "$(holders)" -gt 0 ]; do sleep $tick; done
  quiet "$REAPER_GRACE" || continue
  # Closes the door: it fails when a holder came, and then the reaper waits
  # again. The lock stays until the exit, so a holder that comes later is
  # refused and holds the next reaper of the run.
  flock -n -x 9 || continue
  abandoned
  pass
  checked=0
  while [ "$checked" -lt "$REAPER_PASSES" ]; do
    sleep "$(seconds "$REAPER_INTERVAL")"
    checked=$((checked + 1))
    pass
  done
  # Docker refuses a restart policy on a container with AutoRemove, so the
  # reaper removes itself. When that fails, the engine starts it again after
  # the exit, and it does its passes again.
  once docker rm -f "$found" >/dev/null
  exit 0
done
`;
}

/**
 * The body of the reaper of this process's run, with its inputs in its
 * environment and the file `socket` of the engine's host as its socket. The
 * mount is a `bind` mount, so a `socket` that the engine's host does not have
 * fails the create and creates no directory there. It has no restart policy
 * and no AutoRemove: the reaper sets its policy once it verified its socket,
 * and removes itself at its end. Its stop signal is SIGKILL: its `sh` is PID 1
 * with no trap for SIGTERM, so SIGTERM does not end it. A start after a kill
 * is safe at each point (testing ADR 0022, ADR 0034). The script is the last
 * variable of its environment, and `sh` runs it with `eval` (ADR 0034).
 */
function reaperRequest(
  socket: string,
  creator: string,
): EngineApi.ContainerCreateRequest {
  const self = randomUUID();
  return {
    Image: REAPER_IMAGE,
    Entrypoint: ['sh', '-c', 'eval "$REAPER_SCRIPT"'],
    Cmd: [],
    StopSignal: 'SIGKILL',
    Env: [
      `REAPER_RUN=${processRun}`,
      `REAPER_SELF=${self}`,
      `REAPER_CREATOR=${creator}`,
      `REAPER_GRACE=${SETTINGS.grace}`,
      `REAPER_INTERVAL=${SETTINGS.interval}`,
      `REAPER_PASSES=${SETTINGS.passes}`,
      `REAPER_REQUEST_TIMEOUT=${SETTINGS.requestTimeout}`,
      `REAPER_FIRST_HOLDER=${SETTINGS.firstHolder}`,
      `REAPER_LEASE_PATIENCE=${SETTINGS.leasePatience}`,
      `REAPER_SCRIPT=${script()}`,
    ],
    Labels: {
      [REAPER_LABEL]: processRun,
      [SELF_LABEL]: self,
      [SOCKET_LABEL]: socket,
    },
    HostConfig: {
      Mounts: [{ Type: 'bind', Source: socket, Target: SOCKET }],
    },
  };
}

/**
 * The sources of the reaper's socket on the engine's host, in the order a
 * hold tries them (testing ADR 0020, item 14): the socket of the engine's
 * host, and the path of the engine's socket when `endpoint` is a `unix://`
 * host.
 */
function socketSources(endpoint: string): string[] {
  if (!endpoint.startsWith('unix://')) return [SOCKET];
  const own = new URL(endpoint).pathname;
  return own === SOCKET ? [SOCKET] : [SOCKET, own];
}

/** Resolves when the engine removed `reaper`, which closed its door: an event of the engine, not a poll of its state. */
async function removed(reaper: Container): Promise<void> {
  try {
    await reaper.wait({ condition: 'removed' });
  } catch (error) {
    if (!(error instanceof ContainerNotFoundError)) throw error;
  }
}

/**
 * The state of `reaper` once the engine ended its restart of it (#4508): the
 * engine's events of the reaper tell each change, and the inspect after the
 * watch opened reads the state that they change.
 */
async function restarted(
  docker: Docker,
  reaper: Container,
): Promise<string | undefined> {
  const events = await docker.watch({ filters: { container: [reaper.id] } });
  try {
    const changes = events[Symbol.asyncIterator]();
    for (;;) {
      const state = (await reaper.inspect()).State?.Status;
      if (state !== 'restarting' || (await changes.next()).done === true)
        return state;
    }
  } finally {
    events.destroy();
  }
}

/** A reaper that runs, and the source of its socket on the engine's host. */
interface RunningReaper {
  container: Container;
  socket: string;
  /**
   * Ends the creator lease that this process took to create the reaper,
   * once its hold has its answer; nothing when it found the reaper.
   */
  release(): Promise<void>;
}

/**
 * The creator lease of this process's run (testing ADR 0033): the engine
 * removes it when this process ends, and a new reaper waits for its first
 * hold until a hold comes or this lease is gone. A missing image is pulled.
 */
async function creatorLease(docker: Docker): Promise<EngineLease> {
  const labels = { [CREATOR_LABEL]: processRun };
  for (;;) {
    try {
      const lease = await EngineLease.take(docker, labels);
      if (lease !== undefined) return lease;
    } catch (error) {
      if (!(error instanceof ImageNotFoundError)) throw error;
      await docker.images.pull(error.image);
    }
  }
}

/**
 * The reaper of this process's run, created with `socket` as its socket when
 * it does not exist, and started when it did not start. A reaper that the
 * engine starts again by its policy is waited for until it runs. Gives
 * undefined once a reaper that ends is gone: a later call gets a new one. A
 * missing image is pulled. A reaper that ended and stays, for example one
 * that was stopped, is removed here: nobody else removes it. A `socket` that
 * the engine's host does not have rejects with BindSourceNotFoundError.
 *
 * A process that creates the reaper takes a creator lease first, and the
 * reaper names it, as Kubernetes writes the owner of an object when it
 * creates it. A process that finds the reaper takes none.
 */
async function running(
  docker: Docker,
  socket: string,
): Promise<RunningReaper | undefined> {
  const name = reaperName(processRun);
  await using creation = new AsyncDisposableStack();
  let reaper = await docker.containers.find(name);
  if (reaper === undefined) {
    const lease = creation.use(await creatorLease(docker));
    const request = reaperRequest(socket, lease.id);
    try {
      ({ container: reaper } = await docker.containers.createOrGet(request, {
        name,
      }));
    } catch (error) {
      if (!(error instanceof ImageNotFoundError)) throw error;
      await docker.images.pull(error.image);
      ({ container: reaper } = await docker.containers.createOrGet(request, {
        name,
      }));
    }
  }
  let state: string | undefined;
  let source: string | undefined;
  try {
    const inspected = await reaper.inspect();
    state = inspected.State?.Status;
    source = inspected.Config?.Labels?.[SOCKET_LABEL];
    if (state === 'created') {
      await reaper.start();
      state = 'running';
    }
    // A reaper that the engine starts again after a kill or a restart of the
    // engine is `restarting` until it runs: it is not closing (#4508).
    if (state === 'restarting') state = await restarted(docker, reaper);
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return undefined;
    throw error;
  }
  if (state === 'running') {
    const lease = creation.move();
    return {
      container: reaper,
      socket: source ?? socket,
      release: () => lease.disposeAsync(),
    };
  }
  if (state === 'exited' || state === 'dead')
    await reaper.remove({ force: true });
  else await removed(reaper);
  return undefined;
}

/** The codes of a connection to the engine that ended under a read: a dead peer. */
const CONNECTION_ENDS = new Set(['ETIMEDOUT', 'EPIPE']);

/** True for an error that ends the output of an exec when its connection ends. */
const connectionEnded = (error: unknown): boolean =>
  error instanceof IncompleteOutputError ||
  (Error.isError(error) &&
    'code' in error &&
    typeof error.code === 'string' &&
    CONNECTION_ENDS.has(error.code));

/** The first line of the standard output, or undefined when the output ended first. */
async function firstLine(
  output: AsyncIterator<OutputChunk>,
): Promise<string | undefined> {
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const chunk = await output.next();
      if (chunk.done === true) return undefined;
      if (chunk.value.stream !== 'stdout') continue;
      text += decoder.decode(chunk.value.data, { stream: true });
      const end = text.indexOf('\n');
      if (end !== -1) return text.slice(0, end);
    }
  } catch (error) {
    if (connectionEnded(error)) return undefined;
    throw error;
  }
}

/**
 * Resolves when the output of a hold ends, or its connection ends under the
 * read: either way the hold is gone. No test disposes the client of the hold,
 * so any other failure rejects.
 */
async function drained(output: AsyncIterator<OutputChunk>): Promise<void> {
  try {
    while ((await output.next()).done !== true);
  } catch (error) {
    if (!connectionEnded(error)) throw error;
  }
}

/** What the reaper of the run answered a holder. */
type Answer =
  /** The holder holds the door: its `cat` keeps the hold until its input or its output ends. */
  | {
      kind: 'held';
      socket: string;
      holder: ContainerProcess;
      output: AsyncIterator<OutputChunk>;
    }
  /** The reaper verified its socket and closed its door. */
  | { kind: 'closing'; socket: string; reaper: Container }
  /** The reaper ended before it answered. */
  | { kind: 'ended' };

/** The reason in an answer `unverified <reason>` of HOLD. */
const UNVERIFIED = /^unverified (.*)$/;

/**
 * Asks the reaper of this process's run for a hold, and creates it when the
 * run has none on this engine (testing ADR 0020, item 14). A reaper answers
 * only after it found itself through its socket. A reaper whose socket does
 * not reach its engine is removed, and the next of `sources` is tried.
 * Rejects with an error that names the engine and each source with its
 * result when no source reaches it. The creator lease that the hold took is
 * released once the reaper answered.
 */
async function answer(
  docker: Docker,
  sources: readonly string[],
): Promise<Answer> {
  const results = new Map<string, string>();
  for (;;) {
    const socket = sources.find((source) => !results.has(source));
    if (socket === undefined)
      throw new Error(
        `The reaper ${reaperName(processRun)} found no socket of the engine ${docker.host} that reaches that engine: ${[
          ...results,
        ]
          .map(([source, result]) => `${source}: ${result}`)
          .join('; ')}`,
      );
    let reaper;
    try {
      reaper = await running(docker, socket);
    } catch (error) {
      if (!(error instanceof BindSourceNotFoundError)) throw error;
      results.set(socket, 'the engine’s host has no file at this path');
      continue;
    }
    if (reaper === undefined) return { kind: 'ended' };
    let reply;
    try {
      reply = await ask(reaper.container);
    } finally {
      await reaper.release();
    }
    if (reply === undefined) return { kind: 'ended' };
    const { line, holder, output } = reply;
    if (line === 'held')
      return { kind: 'held', socket: reaper.socket, holder, output };
    if (line === 'closing')
      return {
        kind: 'closing',
        socket: reaper.socket,
        reaper: reaper.container,
      };
    const reason = UNVERIFIED.exec(line)?.[1];
    if (reason === undefined) {
      if (await stopped(reaper.container)) return { kind: 'ended' };
      throw new Error(
        `The reaper ${reaperName(processRun)} gave an unknown answer: ${line}`,
      );
    }
    // The run's reaper can have another socket than the one asked for, when
    // another hold of the run created it first. Both sources are marked, so
    // each round marks one more source, and the loop ends.
    results.set(
      socket,
      reaper.socket === socket
        ? reason
        : `the run's reaper uses the source ${reaper.socket}: ${reason}`,
    );
    results.set(reaper.socket, reason);
    await reaper.container.remove({ force: true }).catch((error: unknown) => {
      if (!(error instanceof ContainerNotFoundError)) throw error;
    });
  }
}

/**
 * True when `reaper` no longer runs: the engine removed it, or it is in any
 * other state than `running`. HOLD writes no other line than its answers, but
 * Moby refuses the start of an exec whose container's process ended after
 * the exec's create inside the exec's output, as a line of standard output
 * (`postContainerExecStart`, #7344). The engine's state of the reaper tells
 * that refusal from an answer of a reaper that runs.
 */
async function stopped(reaper: Container): Promise<boolean> {
  try {
    return (await reaper.inspect()).State?.Status !== 'running';
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return true;
    throw error;
  }
}

/** Asks `reaper` for a hold with HOLD, and gives its first line and its exec. Undefined when the reaper ended first. */
async function ask(reaper: Container): Promise<
  | {
      line: string;
      holder: ContainerProcess;
      output: AsyncIterator<OutputChunk>;
    }
  | undefined
> {
  let holder;
  try {
    holder = await reaper.spawn({ Cmd: HOLD }, { stdin: true, ref: false });
  } catch (error) {
    // The reaper ended between the inspect and the exec.
    if (
      error instanceof ContainerNotRunningError ||
      error instanceof ContainerNotFoundError
    )
      return undefined;
    throw error;
  }
  const output = holder[Symbol.asyncIterator]();
  const line = await firstLine(output);
  return line === undefined ? undefined : { line, holder, output };
}

/**
 * A hold that this process took: the output of its exec, the client whose
 * connection carries it, and the source of the socket of its reaper.
 */
interface Held {
  docker: Docker;
  socket: string;
  output: AsyncIterator<OutputChunk>;
}

/**
 * Holds the reaper of the run over `docker`, trying the sources of its socket
 * in the order of `sources`, and creates it when the run has none on this
 * engine. A reaper that closed is waited for until the engine removed it,
 * and one that ends while the hold starts is tried again: each next try
 * starts at the end of the one before, at most `tries` tries in all.
 */
async function take(
  docker: Docker,
  sources: readonly string[],
  tries: number,
): Promise<Held> {
  let order = sources;
  for (let attempt = 0; attempt < tries; attempt++) {
    const reply = await answer(docker, order);
    if (reply.kind === 'ended') continue;
    const { socket } = reply;
    order = [socket, ...order.filter((source) => source !== socket)];
    if (reply.kind === 'held') return { docker, socket, output: reply.output };
    await removed(reply.reaper);
  }
  throw new Error(
    `The reaper ${reaperName(processRun)} ended or closed on each of ${tries} tries to hold it`,
  );
}

/**
 * The hold of this process on the reaper of its run: one `cat` exec with
 * `ref: false` that holds the door of the reaper (testing ADR 0020, item 7),
 * on a client of its own that no test disposes (testing ADR 0050). It ends
 * when this process exits, for any reason: the kernel closes its connection.
 * A take that failed is not kept, so the next holdReaper() takes it again.
 */
let processHold: Promise<Held> | undefined;

/**
 * Takes the hold of this process: over the client of `previous`, with the
 * source of its reaper's socket first (testing ADR 0020, item 14), or over a
 * new client. When the hold ends while this process lives, it is taken again
 * at the end of its output: on the same reaper, or on the next one when that
 * reaper closed. The first take stops after `SETTINGS.retries` more tries and
 * rejects to its caller; a take again has no caller, so it tries until it
 * holds, each try at the end of the one before: the end of the reaper's exec
 * or inspect, or the engine's removal of a reaper that closed. No timer
 * starts a try (testing polls here). A take again that fails for another
 * reason, such as an engine that cannot be reached, is not kept, and the next
 * holdReaper() takes the hold. A read of its output that fails for another
 * reason than the end of its connection rejects, with no caller: the test
 * process fails with it.
 */
function hold(previous: Held | undefined): Promise<Held> {
  const taking = (async () => {
    if (previous === undefined) {
      const docker = await Docker.connect({
        clock: globalThis,
        environment: process.env,
      });
      return take(docker, socketSources(docker.host), SETTINGS.retries + 1);
    }
    const { docker, socket } = previous;
    return take(
      docker,
      [
        socket,
        ...socketSources(docker.host).filter((source) => source !== socket),
      ],
      Number.POSITIVE_INFINITY,
    );
  })();
  processHold = taking;
  void taking.then(
    (held) =>
      drained(held.output).finally(() => {
        if (processHold === taking) void hold(held);
      }),
    () => {
      if (processHold === taking) processHold = undefined;
    },
  );
  return taking;
}

/**
 * Resolves once this process holds the reaper of its run on the engine that
 * its environment selects, and creates that reaper when the run has none.
 * The hold belongs to the process, not to a caller: `signal`, such as
 * `t.signal`, ends only this wait for it. Hold before labelling an object
 * with a value of `processRun` (testing ADR 0020, item 11).
 */
export async function holdReaper(signal: AbortSignal): Promise<void> {
  using _waiting = waiters.hold();
  await untilAborted(processHold ?? hold(undefined), signal);
}

/** A port that keeps no message and, once ref'd, keeps this process running. */
function idlePort(): MessagePort {
  const { port1 } = new MessageChannel();
  port1.start();
  port1.unref();
  return port1;
}

/**
 * Keeps this process running while a caller waits for its hold. The exec of a
 * hold and the attach of its creator lease keep no process running (`ref:
 * false`), so a process whose only work is that wait would exit before the
 * reaper answered (the readiness timer of testing's hold is ref'd for this).
 */
const waiters = new RefCount(idlePort());
