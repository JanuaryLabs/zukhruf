import { randomUUID } from 'node:crypto';

import pMemoize, { pMemoizeClear } from 'p-memoize';

import {
  type Clock,
  Latch,
  WaitGroup,
  poll,
  timeout,
  untilAborted,
} from '@zukhruf/async';
import {
  BindSourceNotFoundError,
  ClientDisposedError,
  type Container,
  ContainerNotFoundError,
  ContainerNotRunningError,
  type ContainerProcess,
  type Docker,
  type EngineApi,
  type ExecProcess,
  ImageNotFoundError,
  IncompleteOutputError,
  type OutputChunk,
} from '@zukhruf/docker';
import { type DockerLease, DockerLeases } from '@zukhruf/docker-lease';

import { type Collector, ENDED, KIND_LABEL } from '../databases/collector.ts';
import {
  DATABASE_LABEL,
  DATABASE_SERVER_LABEL,
  LOGIN_DATABASE_LABEL,
  LOGIN_LABEL,
  LOGIN_SERVER_LABEL,
} from '../databases/database-record.ts';
import { mariadb, mysql } from '../databases/mysql-family-collector.ts';
import { postgres } from '../databases/postgres-collector.ts';
import { dropLogin, sqlserver } from '../databases/sqlserver-collector.ts';
import {
  TEST_RUN_LABEL,
  directoryParent,
  directoryPrefix,
} from './run-records.ts';

/** An official Docker CLI image, pinned (ADR 0020, item 10). */
export const REAPER_IMAGE = 'docker:28.5.2-cli';

/** Marks the reaper of a run, with the run's id. It is not the run's label: the reaper would remove itself. */
export const REAPER_LABEL = 'dev.zukhruf.testing.reaper';

/** Marks a reaper with a value of its own, which it looks for through its socket (ADR 0020, item 14). */
const SELF_LABEL = 'dev.zukhruf.testing.reaper.self';

/** Marks a reaper with the source of its socket on the engine's host (ADR 0020, item 14). */
const SOCKET_LABEL = 'dev.zukhruf.testing.reaper.socket';

/** The path of the engine's socket in a reaper, where its `docker` CLI looks by default. */
const SOCKET = '/var/run/docker.sock';

/** The mount in a reaper of the folder of the engine's host that holds the host directories (ADR 0023). */
const DIRECTORIES = '/directories';

/** Marks a server that `reuse()` shares (ADR 0019). */
export const SERVER_LABEL = 'dev.zukhruf.testing.server';

/**
 * The kind of a lease: `process` for a test process that reuses shared
 * servers, `sweep` for a reaper that removes them, `creator` for the
 * process that creates the reaper of its run, until its first hold, `build`
 * for the process that builds an image that the engine does not have.
 */
export const LEASE_LABEL = 'dev.zukhruf.testing.lease';

/** The fingerprint of the shared server that a lease is for (ADR 0019). */
export const LEASED_SERVER_LABEL = 'dev.zukhruf.testing.lease.server';

/** The smallest image with `sh`, `cat`, `head`, `timeout` and `mkfifo`. A missing image is pulled by the caller. */
export const LEASE_IMAGE = 'busybox:1.37.0';

/**
 * Marks each lease of `@zukhruf/docker-lease` (its ADR 0002). `released()`
 * rejects for a container that has the name of a lease and not this label, so
 * the sweep lease, which the shell of the reaper takes, has it too.
 */
const DOCKER_LEASE_LABEL = 'dev.zukhruf.docker-lease';

/** The name of the sweep lease of the shared server of `fingerprint` on an engine. */
export const sweepLeaseName = (fingerprint: string): string =>
  `zukhruf-testing-server-sweep-${fingerprint}`;

/** The inputs of a reaper, in milliseconds where they are times (ADR 0020, item 4). */
export interface ReaperSettings {
  /** The wait after the last holder ended, before the first pass. */
  grace: number;
  /** The wait between two passes. */
  interval: number;
  /** The passes after the first one. */
  passes: number;
  /** The time limit of each request to the engine. */
  requestTimeout: number;
  /** The tries of a removal after its first one. */
  retries: number;
  /** The wait for a first holder, after the start. */
  firstHolder: number;
  /** The age from which the reaper removes a shared server that no process lease holds (ADR 0019). */
  serverTtl: number;
  /** The age from which the reaper removes a stopped reaper, such as a kept reaper (ADR 0031). */
  keptTtl: number;
  /** How long the reaper waits for the sweep lease of one server that another holder has (ADR 0014). */
  sweepWait: number;
  /** The tries to take the sweep lease of one server. */
  sweepTries: number;
  /** The time a `created` lease of any kind gets to start before the reaper removes it. */
  leasePatience: number;
  /**
   * The readiness bound of a hold: the longest that a process waits for it
   * from the reaper that runs, with the check of the socket and the answer
   * (ADR 0020, item 15).
   */
  readiness: number;
}

/** The values of the probe and of Ryuk, and of ADR 0014, ADR 0019 and ADR 0020. */
export const REAPER_DEFAULTS: ReaperSettings = {
  grace: 2_000,
  interval: 1_000,
  passes: 5,
  requestTimeout: 10_000,
  retries: 10,
  firstHolder: 60_000,
  serverTtl: 24 * 60 * 60 * 1000,
  keptTtl: 7 * 24 * 60 * 60 * 1000,
  sweepWait: 30_000,
  sweepTries: 3,
  leasePatience: 5_000,
  readiness: 60_000,
};

/** The name of the reaper of the run `runId` on an engine: one reaper for each run (ADR 0020, item 7). */
export const reaperName = (runId: string): string =>
  `zukhruf-testing-reaper-${runId}`;

/** The collector of each kind of shared server (ADR 0011). */
const COLLECTORS: readonly Collector[] = [postgres, mysql, mariadb, sqlserver];

/** The lock file of the reaper: a holder holds it shared, and the reaper closes it exclusive (ADR 0020, item 7). */
const DOOR = '/tmp/door';

/**
 * The file of the reaper's check of its socket: `verified` when the socket
 * reaches the reaper's own engine, else the reason why not (ADR 0020, item 14).
 */
const BIND = '/tmp/bind';

/**
 * The mark of a first holder: a holder writes it once it holds the door, so
 * a hold that ended before the reaper looked still ends the wait for a first
 * holder (ADR 0020, item 9).
 */
const CAME = '/tmp/came';

/**
 * The mark of a start: a restart of the engine or a kill of the reaper keeps
 * it, so a later start knows that it is not the first (ADR 0033).
 */
const STARTED = '/tmp/started';

/** A line here says that the creator lease of the reaper is gone (ADR 0033). */
const CREATOR_GONE = '/tmp/creator-gone';

/**
 * The mark of a call that the request time limit ended: the reaper keeps its
 * container at its end, so its logs keep the line of that call (ADR 0031). A
 * restart keeps the mark, as the logs keep the lines of each start.
 */
const LIMITED = '/tmp/limited';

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

/** A word of `sh` in double quotes. Each `\u0000name\u0000` in `text` becomes the variable `name`. */
function word(text: string): string {
  const escaped = text.replaceAll(/[\\"$`]/g, (character) => `\\${character}`);
  return `"${escaped.replaceAll(/\0(\w+)\0/g, (_, name: string) => `\${${name}}`)}"`;
}

const variable = (name: string): string => `\0${name}\0`;

/** The `case` branch of a collector: drops the database `$database` in the server `$1` with the server's own client. */
function dropBranch(collector: Collector): string {
  const { variable: name, fallback } = collector.credential;
  const drop = collector
    .command(variable('credential'), variable('drop'))
    .map((part) => word(part))
    .join(' ');
  return `
    ${collector.kind})
      credential=$(value ${name})
      ${fallback === undefined ? '' : `[ -n "$credential" ] || credential=${word(fallback)}`}
      drop=${word(collector.drop(variable('database')))}
      bounded "docker exec $1 drop $database" "$1" docker exec "$1" ${drop} >/dev/null ;;`;
}

/** The command in a SQL Server that drops the login `$login` and its user in `$database` as sa, with `$credential` (ADR 0054). */
function dropLoginCommand(): string {
  return sqlserver
    .command(
      variable('credential'),
      dropLogin(variable('login'), variable('database')),
    )
    .map((part) => word(part))
    .join(' ');
}

/**
 * The command of the reaper. Each holder is one `cat` exec that holds the
 * door shared. After the last holder ended, it waits the grace, and a holder
 * that comes back stops the countdown. Then it closes the door, removes the
 * creator leases of any run that stayed created past their patience (#7238),
 * removes the run's containers, drops the logins and then the databases that
 * the run recorded (ADR 0032, ADR 0054), removes the run's other volumes and
 * its host directories, does the re-check passes and removes the expired shared
 * servers, the database and login records of any run whose server is gone
 * (ADR 0032) and the expired stopped
 * reapers, with the door closed. It removes itself, or keeps its
 * container when a call hit its request time limit (ADR 0031).
 */
function script(): string {
  return `
set -u
exec 9>>${DOOR}
# The reaper's own standard error, which the redirection of a call does not reach.
exec 3>&2
# A restart by the engine keeps the files of the last start: a mark of a first
# holder would end the wait for one at once, and an old check of the socket
# would answer a holder before this start checked it (#4508).
rm -f ${CAME} ${BIND}
filter="label=${TEST_RUN_LABEL}=$REAPER_RUN"
tick=0.05
# Milliseconds since boot. Not %d: BusyBox awk caps it at 2^31 - 1 ms, which
# an engine host passes after 24.8 days of uptime; the shell's arithmetic is
# 64-bit.
now() { awk '{ printf "%.0f", $1 * 1000 }' /proc/uptime; }
holders() { pgrep -x cat | wc -l; }
seconds() { awk -v ms="$1" 'BEGIN { print ms / 1000 }'; }
limit=$(seconds "$REAPER_REQUEST_TIMEOUT")
# Runs a call within the request time limit: a watchdog kills the call at the
# limit. A call that the watchdog killed writes one line in the slog text shape
# of Ryuk to the reaper's standard error, with the name $1 of the call and the
# server $2 when it is not empty, and marks the reaper to keep its container
# (ADR 0031). The line names the call and does not copy it: the command of a
# drop holds the credential of its server. The watchdog writes its file before
# its kill, and the exit status 137 says that the kill ended the call. The exit
# status alone is no proof: docker exec also exits 137 when its container is
# removed during the call, and BusyBox timeout gives the status of its program.
bounded() {
  what=$1 server=$2
  shift 2
  "$@" &
  callpid=$!
  fired=/tmp/fired-$callpid
  # The watchdog. Its stop kills its sleep with KILL: a TERM that comes before
  # the exec of the sleep goes to the trap of the shell that forks it, which
  # the exec drops, and that sleep would run to the limit. A stop that comes
  # before the watchdog has the pid of its sleep kills that sleep once it has it.
  (
    stop=
    trap 'stop=1; kill -KILL "\${nap-}" 2>/dev/null' TERM
    sleep "$limit" &
    nap=$!
    [ -z "$stop" ] || kill -KILL "$nap"
    wait "$nap" && [ -z "$stop" ] && : > "$fired" && kill -KILL "$callpid"
    # Reaps the sleep when the trap ended the first wait.
    wait "$nap"
  ) >/dev/null 2>&1 &
  watchdog=$!
  wait "$callpid"
  status=$?
  # With no redirection, the shell writes "Terminated" for the stopped
  # watchdog to the standard error of the call, which a caller can capture.
  kill "$watchdog" 2>/dev/null
  wait "$watchdog" 2>/dev/null
  if [ -e "$fired" ] && [ "$status" -eq 137 ]; then
    : > ${LIMITED}
    echo "level=WARN msg=\\"request time limit\\" call=\\"$what\\"\${server:+ server=$server} limit=$REAPER_REQUEST_TIMEOUT run=$REAPER_RUN" >&3
  fi
  rm -f "$fired"
  return "$status"
}
once() { bounded "$1 \${2-}" "" "$@"; }
# Tries a removal, and again REAPER_RETRIES times, one interval apart.
call() {
  attempt=0
  until once "$@"; do
    attempt=$((attempt + 1))
    [ "$attempt" -gt "$REAPER_RETRIES" ] && return 1
    sleep "$(seconds "$REAPER_INTERVAL")"
  done
}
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
# Reads the environment of the container $1 into env, for value() to read; a
# server $2 goes into the line of a request time limit.
environment() {
  env=$(bounded "docker inspect $1" "\${2-}" docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1")
}
value() { echo "$env" | sed -n "s/^$1=//p" | head -n 1; }

# Drops the database $3 in the server $1 of the kind $2, with the server's own
# client and the credential of its environment.
drop_in() {
  database=$3
  environment "$1" "$1" || return 1
  case $2 in${COLLECTORS.map((collector) => dropBranch(collector)).join('')}
  esac
}

# Succeeds when the server $1 is gone or stopped. A shared server runs with
# AutoRemove, so a server that stopped took its databases with it; a paused
# server still holds them.
ended() {
  state=$(once docker ps -a --no-trunc --filter "id=$1" --format '{{.State}}') || return 1
  case $state in ''|${[...ENDED].join('|')}) return 0 ;; esac
  return 1
}

# Drops each database that the run recorded, in its server, and removes the
# record once the drop succeeded or the server ended. A record whose drop
# failed stays, for the next reaper of the run (ADR 0032). No pass visits a
# server that its run did not record.
records() {
  listed=$(call docker volume ls --filter "$filter" --filter "label=${DATABASE_LABEL}" --format '{{.Name}} {{.Label "${DATABASE_LABEL}"}} {{.Label "${DATABASE_SERVER_LABEL}"}} {{.Label "${KIND_LABEL}"}}') || return 1
  echo "$listed" | while read -r record database server kind; do
    [ -n "$record" ] || continue
    drop_in "$server" "$kind" "$database" || ended "$server" || continue
    call docker volume rm "$record" >/dev/null
  done
}

# Drops the login $2 and its user in the database $3 in the SQL Server $1,
# with its sqlcmd and the sa credential of its environment (ADR 0054).
drop_login() {
  login=$2 database=$3
  environment "$1" "$1" || return 1
  credential=$(value ${sqlserver.credential.variable})
  bounded "docker exec $1 drop login $login" "$1" docker exec "$1" ${dropLoginCommand()} >/dev/null
}

# Drops each login that the run recorded, in its server, and removes the
# record once the drop succeeded or the server ended, as records() does for
# a database. A login belongs to its server, so the drop of the run's
# databases leaves it (#7869). It runs before records(), so the drop also
# takes the login's user in its database.
logins() {
  listed=$(call docker volume ls --filter "$filter" --filter "label=${LOGIN_LABEL}" --format '{{.Name}} {{.Label "${LOGIN_LABEL}"}} {{.Label "${LOGIN_SERVER_LABEL}"}} {{.Label "${LOGIN_DATABASE_LABEL}"}}') || return 1
  echo "$listed" | while read -r record login server database; do
    [ -n "$record" ] || continue
    drop_login "$server" "$login" "$database" || ended "$server" || continue
    call docker volume rm "$record" >/dev/null
  done
}

pass() {
  listed=$(call docker ps -a --no-trunc --filter "$filter" --format '{{.ID}} {{.Label "${SERVER_LABEL}"}}') || return 1
  ids=$(echo "$listed" | awk 'NF == 1 { print $1 }')
  [ -z "$ids" ] || call docker rm -f -v $ids >/dev/null || return 1
  logins || return 1
  records || return 1
  # The run's other volumes: a record has the name of its database or of its login as a label.
  listed=$(call docker volume ls --filter "$filter" --format '{{.Name}} {{.Label "${DATABASE_LABEL}"}}{{.Label "${LOGIN_LABEL}"}}') || return 1
  volumes=$(echo "$listed" | awk 'NF == 1 { print $1 }')
  [ -z "$volumes" ] || call docker volume rm -f $volumes >/dev/null || return 1
  return 0
}

# Removes the run's host directories (ADR 0023), after the first pass removed
# the run's containers, which can write to them. chmod first: where the root
# of a container acts as the user of the engine's host, as on the file sharing
# of Docker Desktop, rm cannot enter a folder that a container made 000.
directories() {
  set -- ${DIRECTORIES}/${directoryPrefix('$REAPER_RUN')}*
  [ -e "$1" ] || return 0
  once chmod -R u+rwx "$@"
  once rm -rf "$@"
}

# Resolves when the lease named $1 is gone; fails at $deadline. A container with
# that name runs or has ended, because a lease gets its name once it runs.
# An inspect that hit its request time limit (bounded's status 137) does not say
# that the lease is gone, so gone() asks again.
gone() {
  while [ "$(now)" -lt "$deadline" ]; do
    state=$(once docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null) || {
      [ $? -eq 137 ] || return 0
      continue
    }
    case $state in exited|dead) once docker rm "$1" >/dev/null 2>&1; return 0 ;; esac
    sleep $tick
  done
  return 1
}

# Takes the sweep lease of the fingerprint $1, for which released() of
# @zukhruf/docker-lease waits: a cat that ends with this reaper, renamed to the
# name of the lease once it runs. No exec holds it and its label says so, so
# that package never calls it dead (its ADR 0005). The engine gives a name to one container.
# The - after the image: socktainer 1.6.1 runs the image's own Cmd when the
# command is empty (#4205).
lease() {
  name="${sweepLeaseName('$1')}"
  fifo=/tmp/lease-$1
  deadline=$(($(now) + REAPER_SWEEP_WAIT))
  rm -f "$fifo" "$fifo.id"
  mkfifo "$fifo"
  docker run -i --rm --cidfile "$fifo.id" --label "${DOCKER_LEASE_LABEL}" --label "${LEASE_LABEL}=sweep" --label "${LEASED_SERVER_LABEL}=$1" --entrypoint cat ${LEASE_IMAGE} - < "$fifo" > /dev/null 2>&1 &
  job=$!
  exec 9> "$fifo"
  started=$(($(now) + REAPER_REQUEST_TIMEOUT))
  until [ -s "$fifo.id" ] && [ "$(once docker inspect -f '{{.State.Status}}' "$(head -n 1 "$fifo.id")" 2>/dev/null)" = running ]; do
    kill -0 "$job" 2>/dev/null && [ "$(now)" -lt "$started" ] || { release; return 1; }
    sleep $tick
  done
  tries=0
  while [ "$tries" -lt "$REAPER_SWEEP_TRIES" ]; do
    tries=$((tries + 1))
    refusal=$(once docker rename "$(head -n 1 "$fifo.id")" "$name" 2>&1) && return 0
    case $refusal in *Conflict*) ;; *) break ;; esac
    gone "$name" || break
  done
  release
  return 1
}

# Ends the container of lease().
release() {
  exec 9>&-
  wait "$job"
}

sweep() {
  lease "$2" || return 0
  if held=$(once docker ps -q --filter "label=${LEASE_LABEL}=process" --filter "label=${LEASED_SERVER_LABEL}=$2") && [ -z "$held" ]; then
    once docker rm -f -v "$1" >/dev/null 2>&1
  fi
  release
}

# Succeeds when the container $1 is older than $2 ms, from its Created time.
expired() {
  created=$(once docker inspect -f '{{.Created}}' "$1") || return 1
  created=\${created%%.*}
  born=$(date -u -D '%Y-%m-%dT%H:%M:%S' -d "\${created%Z}" +%s) || return 1
  [ $((($(date -u +%s) - born) * 1000)) -gt "$2" ]
}

# Removes each record of the label $1, of any run, whose server in its label
# $2 is gone: the server took the database or the login with it, and the
# reaper of the record's run may never come back (#7801). A record names a
# server that existed when it was written, and
# the list comes before each look, so a server that a look misses is gone for
# good. Each look asks for the server by its id, as the garbage collector of
# Kubernetes asks for the owner of a dependent: one inspect, and no exec in a
# server. A look that fails for any other reason keeps the record.
orphans() {
  listed=$(once docker volume ls --filter "label=$1" --format "{{.Name}} {{.Label \\"$2\\"}}") || return 0
  echo "$listed" | while read -r record server; do
    [ -n "$server" ] || continue
    look=$(once docker inspect --type container -f . "$server" 2>&1) && continue
    case $look in *"No such container"*) ;; *) continue ;; esac
    once docker volume rm "$record" >/dev/null 2>&1
  done
}

expire() {
  if servers=$(once docker ps -a --no-trunc --filter "label=${SERVER_LABEL}" --format '{{.ID}} {{.Label "${SERVER_LABEL}"}}'); then
    echo "$servers" | while read -r id fingerprint; do
      [ -n "$fingerprint" ] || continue
      expired "$id" "$REAPER_SERVER_TTL" || continue
      sweep "$id" "$fingerprint"
    done
  fi
  orphans ${DATABASE_LABEL} ${DATABASE_SERVER_LABEL}
  orphans ${LOGIN_LABEL} ${LOGIN_SERVER_LABEL}
}

# Removes each stopped reaper that is older than REAPER_KEPT_TTL, such as a
# reaper that kept its container (ADR 0031). With no -f: the engine refuses
# the removal of a reaper that runs. The list gives the time of each create,
# in the time zone of the reaper, UTC, so the reaper inspects none of them.
forget() {
  stopped=$(once docker ps -a --no-trunc --filter "label=${REAPER_LABEL}" --filter status=exited --filter status=dead --format '{{.ID}} {{.CreatedAt}}') || return 0
  echo "$stopped" | while read -r id day time rest; do
    [ -n "$id" ] || continue
    born=$(date -u -D '%Y-%m-%d %H:%M:%S' -d "$day $time" +%s) || continue
    [ $((($(date -u +%s) - born) * 1000)) -gt "$REAPER_KEPT_TTL" ] || continue
    once docker rm -v "$id" >/dev/null 2>&1
  done
}

# Starts each reaper of another run that stayed created for longer than its
# creator's start window: one inspect and one start, each within the request
# time limit in that reaper's own environment (ADR 0020, item 13). A reaper
# that is not created is never touched.
revive() {
  stale=$(once docker ps -aq --no-trunc --filter "label=${REAPER_LABEL}" --filter status=created) || return 0
  for id in $stale; do
    environment "$id" || continue
    [ "$(value REAPER_RUN)" != "$REAPER_RUN" ] || continue
    window=$(value REAPER_REQUEST_TIMEOUT)
    [ -n "$window" ] || continue
    created=$(once docker inspect -f '{{.Created}}' "$id") || continue
    created=\${created%%.*}
    born=$(date -u -D '%Y-%m-%dT%H:%M:%S' -d "\${created%Z}" +%s) || continue
    # Whole seconds: the age is at most 1 s more than it reads.
    [ $((($(date -u +%s) - born - 1) * 1000)) -gt $((2 * window)) ] || continue
    once docker start "$id" >/dev/null 2>&1
  done
}

# Removes each lease, of any kind and any run, that stayed created for longer
# than REAPER_LEASE_PATIENCE (ADR 0033, #7238): its process died between the
# create and the start. No reaper comes for a creator lease, whose process had
# no hold yet, or for a sweep lease, which has no run. With no -f: the engine
# lets only one of this removal and the start of the lease succeed. hold() of
# @zukhruf/docker-lease then takes a new lease, and a sweep keeps its server.
# The list gives the time of each create in UTC, as in forget().
abandoned() {
  stale=$(once docker ps -a --no-trunc --filter "label=${LEASE_LABEL}" --filter status=created --format '{{.ID}} {{.CreatedAt}}') || return 0
  echo "$stale" | while read -r id day time rest; do
    [ -n "$id" ] || continue
    born=$(date -u -D '%Y-%m-%d %H:%M:%S' -d "$day $time" +%s) || continue
    # Whole seconds: the age is at most 1 s more than it reads.
    [ $((($(date -u +%s) - born - 1) * 1000)) -gt "$REAPER_LEASE_PATIENCE" ] || continue
    once docker rm "$id" >/dev/null 2>&1
  done
}

# Looks through the socket for this reaper, by the value of its own label
# (ADR 0020, item 14). A socket that does not answer, or that reaches another
# engine, is not the socket of this reaper's engine. Then the reaper removes
# nothing: it writes why, for a holder to read, and waits for that holder to
# remove it.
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
# lease of the process that created it is gone (ADR 0033): the engine removes
# that lease when the process ends. The watch starts at $since, before the
# look, so a removal between the two is not lost, as a Kubernetes informer
# lists and then watches. The watch and the look both append to the mark: a
# watch that opened it with > after the look wrote would erase the look's
# line, and a reaper whose creator was already gone then waited for ever
# (#5739, 0.8.143). A start after a restart of the engine or a kill of
# the reaper finds the mark of an earlier start, and keeps its wait for a
# first holder (#4508).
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
  directories
  checked=0
  while [ "$checked" -lt "$REAPER_PASSES" ]; do
    sleep "$(seconds "$REAPER_INTERVAL")"
    checked=$((checked + 1))
    pass
  done
  expire
  forget
  revive
  # A reaper with a call that hit its request time limit keeps its container,
  # stopped, so its logs keep the line of that call (ADR 0031). It ends its
  # restart policy, which would start it again after its exit, and it frees
  # the name of the run's reaper for the next reaper of the run. When one of
  # the two fails, it removes itself.
  if [ -e ${LIMITED} ] && once docker update --restart no "$found" >/dev/null && once docker rename "$found" "${reaperName('$REAPER_RUN')}-$REAPER_SELF" >/dev/null; then
    exit 0
  fi
  # Docker refuses a restart policy on a container with AutoRemove, so the
  # reaper removes itself. When that fails, the engine starts it again after
  # the exit, and it does its passes again.
  call docker rm -f "$found" >/dev/null
  exit 0
done
`;
}

/**
 * The body of the reaper of the run `runId`, with its inputs in its
 * environment and the file `socket` of the engine's host as its socket. The
 * mount is a `bind` mount, so a `socket` that the engine's host does not have
 * fails the create and creates no directory there. It mounts `directories`,
 * the folder of the engine's host that holds the host directories, and the
 * engine creates that folder when its host has none, as the host of an engine
 * that a relay reaches does not: the run's engine objects do not wait for its
 * directories (ADR 0023). It has no restart policy and no AutoRemove: the
 * reaper sets its policy once it verified its socket, and removes itself at
 * its end, or keeps its container (ADR 0031). Its stop signal is SIGKILL. Its
 * `sh` is PID 1 with no trap for SIGTERM, so SIGTERM does not end it, and the
 * engine sent SIGKILL after the 10 s of the stop timeout. A start after a kill
 * is safe at each point (ADR 0022, ADR 0034).
 *
 * The script is the last variable of its environment, and `sh` runs it with
 * `eval`: the engine's list of containers carries each command and no
 * environment, and each reaper lists every stopped reaper at its end
 * (`forget`), so a script in the command made that list grow by its size with
 * each kept reaper (ADR 0034).
 */
export function reaperRequest(
  runId: string,
  settings: ReaperSettings,
  socket: string,
  directories: string,
  creator: string,
): EngineApi.ContainerCreateRequest & { Env: string[] } {
  const self = randomUUID();
  return {
    Image: REAPER_IMAGE,
    Entrypoint: ['sh', '-c', 'eval "$REAPER_SCRIPT"'],
    Cmd: [],
    StopSignal: 'SIGKILL',
    Env: [
      `REAPER_RUN=${runId}`,
      `REAPER_SELF=${self}`,
      `REAPER_CREATOR=${creator}`,
      `REAPER_GRACE=${settings.grace}`,
      `REAPER_INTERVAL=${settings.interval}`,
      `REAPER_PASSES=${settings.passes}`,
      `REAPER_REQUEST_TIMEOUT=${settings.requestTimeout}`,
      `REAPER_RETRIES=${settings.retries}`,
      `REAPER_FIRST_HOLDER=${settings.firstHolder}`,
      `REAPER_SERVER_TTL=${settings.serverTtl}`,
      `REAPER_KEPT_TTL=${settings.keptTtl}`,
      `REAPER_SWEEP_WAIT=${settings.sweepWait}`,
      `REAPER_SWEEP_TRIES=${settings.sweepTries}`,
      `REAPER_LEASE_PATIENCE=${settings.leasePatience}`,
      `REAPER_SCRIPT=${script()}`,
    ],
    Labels: {
      [REAPER_LABEL]: runId,
      [SELF_LABEL]: self,
      [SOCKET_LABEL]: socket,
    },
    HostConfig: {
      Mounts: [
        { Type: 'bind', Source: socket, Target: SOCKET },
        {
          Type: 'bind',
          Source: directories,
          Target: DIRECTORIES,
          BindOptions: { CreateMountpoint: true },
        },
      ],
    },
  };
}

/**
 * The sources of the reaper's socket on the engine's host, in the order a
 * hold tries them (ADR 0020, item 14): the socket of the engine's host, and
 * the path of the engine's socket when `endpoint` is a `unix://` host.
 */
function socketSources(endpoint: string): string[] {
  if (!endpoint.startsWith('unix://')) return [SOCKET];
  const own = new URL(endpoint).pathname;
  return own === SOCKET ? [SOCKET] : [SOCKET, own];
}

/**
 * The longest that a reaper can run after it closed its door: its first pass,
 * the removal of the run's host directories (a chmod and a remove, each within
 * `requestTimeout`), its re-check passes, `interval` apart, its expiry pass
 * with one sweep, the removal of one expired stopped reaper, the start of one
 * reaper left `created`, and its removal of itself, which takes longer than
 * the update and the rename of a reaper that keeps its container. The
 * removal of the abandoned creator leases lists them with their ages and
 * removes one. A pass
 * makes four removals (the list and the removal of the containers, then of
 * the volumes), each with its first try and `retries` more, `interval` apart
 * and each within `requestTimeout`, and one list of the shared servers. The expiry pass lists the servers and, for one expired
 * server, inspects it, waits `sweepWait` at most for its sweep lease, lists
 * its process leases and removes it; then it lists the database records, and
 * for one record inspects its server and removes the record. The removal of
 * an expired stopped reaper lists them with their ages and removes one. The
 * start of a reaper left `created` lists them, inspects one twice and starts
 * it. Each database to drop, each other expired server, database record or
 * stopped reaper, each other reaper to start and each other abandoned creator
 * lease adds to this, so a hold that
 * waits longer fails.
 */
export function closingTime(settings: ReaperSettings): number {
  const { requestTimeout, retries, interval, passes, sweepWait } = settings;
  const removal = (retries + 1) * requestTimeout + retries * interval;
  const pass = 4 * removal + requestTimeout;
  const expiry = 7 * requestTimeout + sweepWait;
  const forgetting = 2 * requestTimeout;
  const revival = 4 * requestTimeout;
  const directories = 2 * requestTimeout;
  const abandoned = 2 * requestTimeout;
  return (
    (passes + 1) * pass +
    directories +
    abandoned +
    passes * interval +
    expiry +
    forgetting +
    revival +
    removal
  );
}

/**
 * Resolves when `reaper`, which closed its door, ended: the engine removed it,
 * or it stopped and kept its container (ADR 0031). Its waits keep no process
 * running. Fails after the closing time of the reaper, or with the reason of
 * `signal`.
 */
async function closed(
  docker: Docker,
  reaper: Container,
  settings: ReaperSettings,
  clock: Clock,
  signal: AbortSignal,
): Promise<void> {
  const ms = closingTime(settings);
  const ended = await poll(
    async () => {
      const state = (await docker.containers.inspect(reaper.id, { signal }))
        ?.State?.Status;
      return state === undefined || state === 'exited' || state === 'dead'
        ? true
        : undefined;
    },
    {
      interval: settings.interval,
      signal,
      clock,
      deadline: clock.performance.now() + ms,
      ref: false,
    },
  );
  if (ended === undefined)
    throw new Error(
      `The reaper ${reaper.id} closed and did not end within ${ms} ms`,
    );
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
 * A creator lease of the run `runId` (ADR 0033): the engine removes it when
 * this process ends, and a new reaper waits for its first hold until a hold
 * comes or this lease is gone. A missing image is pulled, as a step of its
 * own.
 */
async function creatorLease(
  docker: Docker,
  runId: string,
  signal: AbortSignal,
  steps: HoldSteps,
): Promise<DockerLease> {
  const leases = new DockerLeases({
    docker,
    image: LEASE_IMAGE,
    labels: { [TEST_RUN_LABEL]: runId, [LEASE_LABEL]: 'creator' },
  });
  try {
    return await leases.hold({ signal });
  } catch (error) {
    if (!(error instanceof ImageNotFoundError)) throw error;
    steps.begin(`the pull of the image ${error.image}`);
    await docker.images.pull(error.image, { signal });
    steps.begin('the creator lease of the reaper');
    return leases.hold({ signal });
  }
}

/**
 * The reaper of `runId`, created with `socket` as its socket when it does not
 * exist, and started when it did not start. A reaper that the engine starts
 * again by its policy is waited for, one `interval` apart, until it runs.
 * Gives undefined once a reaper that ends is gone: a later call gets a new
 * one. A missing image is pulled. A reaper that ended and stays, for example
 * one that was stopped, is removed here: nobody else removes it. A `socket` that the
 * engine's host does not have rejects with BindSourceNotFoundError. Each
 * call to the engine stops when the signal of `bound` aborts, and `bound`
 * starts once the reaper runs: each step before waits for its answer.
 *
 * A process that creates the reaper takes a creator lease first, and the
 * reaper names it, as Kubernetes writes the owner of an object when it
 * creates it. A process that finds the reaper takes none: most holds find
 * it, and a lease costs a create, an attach, a start and an exec.
 */
async function running(
  docker: Docker,
  endpoint: string,
  runId: string,
  settings: ReaperSettings,
  clock: Clock,
  socket: string,
  bound: ReadinessBound,
  steps: HoldSteps,
): Promise<RunningReaper | undefined> {
  const name = reaperName(runId);
  const { signal } = bound;
  await using creation = new AsyncDisposableStack();
  steps.begin('the find of the reaper');
  let reaper = await docker.containers.find(name, { signal });
  if (reaper === undefined) {
    steps.begin('the creator lease of the reaper');
    const lease = creation.use(
      await creatorLease(docker, runId, signal, steps),
    );
    const request = reaperRequest(
      runId,
      settings,
      socket,
      directoryParent(endpoint),
      lease.id,
    );
    try {
      steps.begin('the create of the reaper');
      ({ container: reaper } = await docker.containers.createOrGet(request, {
        name,
        signal,
      }));
    } catch (error) {
      if (!(error instanceof ImageNotFoundError)) throw error;
      steps.begin(`the pull of the image ${error.image}`);
      await docker.images.pull(error.image, { signal });
      steps.begin('the create of the reaper');
      ({ container: reaper } = await docker.containers.createOrGet(request, {
        name,
        signal,
      }));
    }
  }
  let state: string | undefined;
  let source: string | undefined;
  try {
    steps.begin('the inspect of the reaper');
    const inspected = await reaper.inspect({ signal });
    state = inspected.State?.Status;
    source = inspected.Config?.Labels?.[SOCKET_LABEL];
    if (state === 'created') {
      steps.begin('the start of the reaper');
      await reaper.start({ signal });
      state = 'running';
    }
    // A reaper that the engine starts again after a kill or a restart of the
    // engine is `restarting` until it runs: it is not closing (#4508).
    if (state === 'restarting') {
      steps.begin('the restart of the reaper');
      state = await poll(
        async () => {
          const status = (await reaper.inspect({ signal })).State?.Status;
          return status === 'restarting' ? undefined : status;
        },
        { interval: settings.interval, signal, clock, ref: false },
      );
    }
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return undefined;
    throw error;
  }
  if (state === 'running') {
    bound.start();
    const lease = creation.move();
    return {
      container: reaper,
      socket: source ?? socket,
      release: () => lease.disposeAsync(),
    };
  }
  if (state === 'exited' || state === 'dead') {
    steps.begin('the removal of the ended reaper');
    await reaper.remove({ force: true, signal });
  } else {
    steps.begin('the end of the closing reaper');
    await closed(docker, reaper, settings, clock, signal);
  }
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
 * Resolves when the output of a hold ends or fails: either way the hold is
 * gone. Tells whether the disposal of the client ended it.
 */
async function drained(
  output: AsyncIterator<OutputChunk>,
): Promise<'disposed' | 'ended'> {
  try {
    while ((await output.next()).done !== true);
  } catch (error) {
    // Any other failure, such as a lost connection (#7229), ends the hold too.
    if (error instanceof ClientDisposedError) return 'disposed';
  }
  return 'ended';
}

/** What the reaper of a run answered a holder. */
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
 * Asks the reaper of `runId` for a hold, and creates it when the run has
 * none on this engine (ADR 0020, item 14). A reaper answers only after it
 * found itself through its socket. A reaper whose socket does not reach its
 * engine is removed, and the next of `sources` is tried. Rejects with an
 * error that names the engine and each source with its result when no source
 * reaches it. Each call to the engine stops when the signal of `bound`
 * aborts. The release of a creator lease goes to `releases` once the reaper
 * answered, and the answer does not wait for it.
 */
async function answer(
  docker: Docker,
  endpoint: string,
  runId: string,
  settings: ReaperSettings,
  clock: Clock,
  sources: readonly string[],
  bound: ReadinessBound,
  steps: HoldSteps,
  releases: CreatorLeaseReleases,
): Promise<Answer> {
  const { signal } = bound;
  const results = new Map<string, string>();
  for (;;) {
    const socket = sources.find((source) => !results.has(source));
    if (socket === undefined)
      throw new Error(
        `The reaper ${reaperName(runId)} found no socket of the engine ${endpoint} that reaches that engine: ${[
          ...results,
        ]
          .map(([source, result]) => `${source}: ${result}`)
          .join('; ')}`,
      );
    let reaper;
    try {
      reaper = await running(
        docker,
        endpoint,
        runId,
        settings,
        clock,
        socket,
        bound,
        steps,
      );
    } catch (error) {
      if (!(error instanceof BindSourceNotFoundError)) throw error;
      results.set(socket, 'the engine’s host has no file at this path');
      continue;
    }
    if (reaper === undefined) return { kind: 'ended' };
    let reply;
    try {
      reply = await ask(reaper.container, signal, steps);
    } finally {
      releases.add(reaper.release);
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
      steps.begin('the inspect of the reaper after an answer of the engine');
      if (await stopped(reaper.container, signal)) return { kind: 'ended' };
      throw new Error(
        `The reaper ${reaperName(runId)} gave an unknown answer: ${line}`,
      );
    }
    // The run's reaper can have another socket than the one asked for, when
    // another process of the run created it first. Both sources are marked,
    // so each round marks one more source, and the loop ends.
    results.set(
      socket,
      reaper.socket === socket
        ? reason
        : `the run's reaper uses the source ${reaper.socket}: ${reason}`,
    );
    results.set(reaper.socket, reason);
    await reaper.container
      .remove({ force: true, signal })
      .catch((error: unknown) => {
        if (!(error instanceof ContainerNotFoundError)) throw error;
      });
  }
}

/**
 * True when `reaper` no longer runs: the engine removed it, or it is in any
 * other state than `running`. HOLD writes no other line than its answers, but
 * Moby refuses the start of an exec whose container's process ended after
 * the exec's create inside the exec's output, as a line of standard output
 * (`postContainerExecStart`, #7344), such as `FailedPrecondition: container
 * <id> init process is not running`. The engine's state of the reaper tells
 * that refusal from an answer of a reaper that runs.
 */
async function stopped(
  reaper: Container,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return (await reaper.inspect({ signal })).State?.Status !== 'running';
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return true;
    throw error;
  }
}

/**
 * Asks `reaper` for a hold with HOLD, and gives its first line and its exec.
 * Undefined when the reaper ended first. An abort of `signal` before the
 * caller's hold settled ends the exec.
 */
async function ask(
  reaper: Container,
  signal: AbortSignal,
  steps: HoldSteps,
): Promise<
  | {
      line: string;
      holder: ContainerProcess;
      output: AsyncIterator<OutputChunk>;
    }
  | undefined
> {
  let holder;
  try {
    steps.begin('the exec of HOLD in the reaper');
    holder = await reaper.spawn(
      { Cmd: HOLD },
      { stdin: true, ref: false, signal },
    );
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
  steps.begin('the answer of the reaper', (signal) =>
    holdState(reaper, holder, signal),
  );
  const line = await firstLine(output);
  return line === undefined ? undefined : { line, holder, output };
}

/**
 * The slow part of the answer of `reaper` to the exec `holder` of HOLD, from
 * one read of each of their states (ADR 0020, item 15): the engine has not
 * started the process (`Pid` 0, also while `Running` is true right after the
 * start), HOLD waits for the reaper's check of its socket (no BIND), or HOLD
 * is past that wait and its answer did not arrive.
 */
async function holdState(
  reaper: Container,
  holder: ExecProcess,
  signal: AbortSignal,
): Promise<string> {
  try {
    const [exec, bind] = await Promise.all([
      holder.inspect({ signal }),
      reaper.stat(BIND, { signal }),
    ]);
    if (exec.Pid === 0) return 'the engine has not started the HOLD process';
    if (exec.Running && bind === undefined)
      return 'HOLD waits for the reaper’s check of its socket';
    return 'HOLD answered, and the output did not arrive';
  } catch (error) {
    // The state only names the slow part: each failure of its reads is told,
    // and the error of the bound stays the error of the hold.
    if (signal.aborted && error === signal.reason)
      return 'the reads of the state of HOLD did not answer within the request time limit';
    return `the reads of the state of HOLD failed: ${Error.isError(error) ? error.message : String(error)}`;
  }
}

/**
 * The readiness bound of one try of a hold (ADR 0020, item 15). It starts
 * when the reaper runs, found running or after its start, as the time limit
 * of Ryuk and the startup time limit of a server start after their start:
 * the find, the creator lease, the create and the start of the reaper and
 * the pulls of their images wait for their answer. Past the bound, `signal`
 * aborts with an error that names the reaper, the bound and the step of the
 * hold that was still pending (`HoldSteps`), with the slow part of a step
 * that reads its state, read within `requestTimeout` (#7894). The timer of
 * the bound keeps the process running, unless `ref` is false.
 */
class ReadinessBound implements Disposable {
  readonly #runId: string;
  readonly #settings: ReaperSettings;
  readonly #clock: Clock;
  readonly #ref: boolean;
  readonly #steps: HoldSteps;
  readonly #controller = new AbortController();
  readonly #timers = new DisposableStack();

  constructor(
    runId: string,
    settings: ReaperSettings,
    clock: Clock,
    ref: boolean,
    steps: HoldSteps,
  ) {
    this.#runId = runId;
    this.#settings = settings;
    this.#clock = clock;
    this.#ref = ref;
    this.#steps = steps;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /**
   * Starts the bound. A try whose reaper on one socket source did not verify
   * it starts it again for the next source, and that timer ends no earlier.
   */
  start(): void {
    const { readiness } = this.#settings;
    const limit = this.#timers.use(
      timeout(readiness, { clock: this.#clock, ref: this.#ref }),
    );
    limit.signal.addEventListener(
      'abort',
      () => void this.#expire(readiness, limit.signal.reason),
      { once: true },
    );
  }

  /** Aborts with the steps of the hold, unless the try ended while the state of its step was read. */
  async #expire(readiness: number, cause: unknown): Promise<void> {
    const reads = this.#timers.use(
      timeout(this.#settings.requestTimeout, {
        clock: this.#clock,
        ref: this.#ref,
      }),
    );
    const steps = await this.#steps.describe(reads.signal);
    if (this.#timers.disposed) return;
    this.#controller.abort(
      new Error(
        `The hold of the reaper ${reaperName(this.#runId)} was not ready within its readiness bound of ${readiness} ms: ${steps}`,
        { cause },
      ),
    );
  }

  [Symbol.dispose](): void {
    this.#timers.dispose();
  }
}

/**
 * The releases of the creator leases that a hold took (ADR 0033). A release
 * runs beside the hold, which is ready once the reaper answered: the reaper
 * needs the lease only until its first hold came (#7894). A failed release is
 * kept until the end of the hold, which then rejects with it.
 */
class CreatorLeaseReleases {
  readonly #runId: string;
  readonly #pending = new WaitGroup();
  readonly #failures: Error[] = [];

  constructor(runId: string) {
    this.#runId = runId;
  }

  add(release: () => Promise<void>): void {
    const pending = this.#pending.add();
    void release()
      .catch((error: unknown) => {
        // The disposal of the client closed the lease's connection, so the engine
        // removes the lease: the release that it stopped did not fail.
        if (error instanceof ClientDisposedError) return;
        this.#failures.push(
          new Error(
            `The release of the creator lease of the reaper ${reaperName(this.#runId)} failed: ${Error.isError(error) ? error.message : String(error)}`,
            { cause: error },
          ),
        );
      })
      .finally(() => pending[Symbol.dispose]());
  }

  /** Resolves when each release ended; rejects with the failure of each one that failed. */
  async settled(): Promise<void> {
    // Each release ends by itself: the engine removes the lease, or the
    // disposal of the client stops the release.
    await this.#pending.wait({ signal: undefined });
    const [first, ...others] = this.#failures;
    if (first === undefined) return;
    if (others.length === 0) throw first;
    throw new AggregateError(
      this.#failures,
      `The releases of ${this.#failures.length} creator leases of the reaper ${reaperName(this.#runId)} failed`,
    );
  }
}

/**
 * The steps of a hold, each from its begin on the clock of the hold. The
 * error of a hold past its readiness bound names the step that was still
 * pending and the time of each step before it, so a failure tells an engine
 * that answers slowly from a reaper that is gone or an image that is pulled
 * (#5062).
 */
class HoldSteps {
  readonly #clock: Clock;
  readonly #done: string[] = [];
  #current: {
    name: string;
    began: number;
    state: ((signal: AbortSignal) => Promise<string>) | undefined;
  };

  constructor(clock: Clock) {
    this.#clock = clock;
    this.#current = {
      name: 'the wait for the hold',
      began: clock.performance.now(),
      state: undefined,
    };
  }

  /** Ends the step that runs, and begins `name`. `state` reads the slow part of the step when it is still pending at the bound. */
  begin(name: string, state?: (signal: AbortSignal) => Promise<string>): void {
    const now = this.#clock.performance.now();
    this.#done.push(
      `${this.#current.name} ${Math.round(now - this.#current.began)} ms`,
    );
    this.#current = { name, began: now, state };
  }

  /** The step that runs and its time now, with its slow part, read within `signal`. */
  async describe(signal: AbortSignal): Promise<string> {
    const { name, began, state } = this.#current;
    const done = this.#done.join(', ');
    const pending = `${name} was still pending after ${Math.round(this.#clock.performance.now() - began)} ms`;
    const named =
      state === undefined ? pending : `${pending}, and ${await state(signal)}`;
    return done === '' ? named : `${named} (before it: ${done})`;
  }
}

/**
 * The hold of this process on the reaper of its run: one `cat` exec with
 * `ref: false` that holds the door of the reaper (ADR 0020, item 7). It ends
 * when this process exits, for any reason. When it ends while this process
 * lives, it is taken again at once: on the same reaper, or on the next one
 * when that reaper closed. The source of the socket of the first reaper that
 * it held is tried first for each next reaper (item 14).
 */
export class ReaperHold {
  readonly #docker: Docker;
  /** The engine as the run names it: an ssh:// engine whose client reaches it at the run's docker.sock (ADR 0024). */
  readonly #endpoint: string;
  readonly #runId: string;
  readonly #settings: ReaperSettings;
  readonly #clock: Clock;
  /** The sources of the reaper's socket, in the order a hold tries them: the source of the last reaper that answered comes first. */
  #sources: readonly string[];
  /** Opens when the disposal of the client ended the hold: the hold is not taken again. */
  readonly #ended = new Latch();
  readonly #releases: CreatorLeaseReleases;

  private constructor(
    docker: Docker,
    endpoint: string,
    runId: string,
    settings: ReaperSettings,
    clock: Clock,
  ) {
    this.#docker = docker;
    this.#endpoint = endpoint;
    this.#runId = runId;
    this.#settings = settings;
    this.#clock = clock;
    this.#sources = socketSources(endpoint);
    this.#releases = new CreatorLeaseReleases(runId);
  }

  /**
   * Holds the reaper of `runId`, and creates it when the run has none on this
   * engine. A reaper that closed is waited for until the engine removed it,
   * and one that ends while the hold starts is tried again: at most
   * `settings.retries` more times. `endpoint` is the engine as the run names
   * it, which decides the reaper's socket and its host directories.
   */
  static async take(
    docker: Docker,
    endpoint: string,
    runId: string,
    settings: ReaperSettings,
    clock: Clock,
  ): Promise<ReaperHold> {
    const hold = new ReaperHold(docker, endpoint, runId, settings, clock);
    await hold.held();
    return hold;
  }

  /**
   * Resolves when this process holds the reaper: at once while the hold
   * lasts, and after the new hold when it ended. A hold that failed is tried
   * again by the next call.
   */
  async held(): Promise<void> {
    await this.#hold(true);
  }

  /**
   * The hold, once at a time: it is cleared when the hold ends, and a failed
   * one is not kept. A call while one runs joins that one, and rejects with
   * its failure. The hold belongs to this process, not to a caller: a caller
   * that leaves leaves it in flight, as `untilAborted` does, for the next
   * caller to join (testbed.ts). Each try has its readiness bound, from the
   * reaper that runs to its answer (`ReadinessBound`); the timer of the bound
   * keeps the process running when `ref` is true. The waits of a hold keep
   * no process running, as its exec does not.
   */
  readonly #hold = pMemoize(
    async (ref: boolean): Promise<void> => {
      const { retries } = this.#settings;
      const steps = new HoldSteps(this.#clock);
      for (let attempt = 0; attempt <= retries; attempt++) {
        using bound = new ReadinessBound(
          this.#runId,
          this.#settings,
          this.#clock,
          ref,
          steps,
        );
        // The abort ends the try also for a call that ignores its signal.
        const reply = await untilAborted(
          answer(
            this.#docker,
            this.#endpoint,
            this.#runId,
            this.#settings,
            this.#clock,
            this.#sources,
            bound,
            steps,
            this.#releases,
          ),
          bound.signal,
        );
        if (reply.kind === 'ended') continue;
        const { socket } = reply;
        this.#sources = [
          socket,
          ...this.#sources.filter((source) => source !== socket),
        ];
        if (reply.kind === 'held') {
          void this.#watch(reply.output);
          return;
        }
        steps.begin('the end of the closing reaper');
        await untilAborted(
          closed(
            this.#docker,
            reply.reaper,
            this.#settings,
            this.#clock,
            bound.signal,
          ),
          bound.signal,
        );
      }
      throw new Error(
        `The reaper ${reaperName(this.#runId)} ended or closed on each of ${retries + 1} tries to hold it`,
      );
    },
    { cacheKey: () => 'hold' },
  );

  /**
   * Resolves when the disposal of the client ended the hold. The hold is then
   * not taken again: a holder that still creates takes a new hold over a
   * client of its own. It waits for each release of a creator lease that the
   * hold took, and rejects with the failure of a release that failed.
   */
  async ended(): Promise<void> {
    await this.#ended.wait();
    await this.#releases.settled();
  }

  /**
   * Ends the hold for good when the disposal of its client closed its output.
   * Otherwise, when its output ends or fails while this process lives, takes
   * the hold again at once, within its readiness bound, and again each
   * `interval` until it holds: the engine can be away, as at its restart
   * (#4508). Its timers keep no process running. A held() in the meantime joins
   * the hold that runs, and rejects with its failure.
   */
  async #watch(output: AsyncIterator<OutputChunk>): Promise<void> {
    const end = await drained(output);
    pMemoizeClear(this.#hold);
    if (end === 'disposed') {
      this.#ended.open();
      return;
    }
    await poll(
      async () => {
        try {
          await this.#hold(false);
          return true;
        } catch {
          // The watch has no caller: held() reports a failure of the hold.
          return undefined;
        }
      },
      {
        interval: this.#settings.interval,
        signal: undefined,
        clock: this.#clock,
        ref: false,
      },
    );
  }
}
