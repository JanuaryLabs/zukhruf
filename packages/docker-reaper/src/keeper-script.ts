import { LEASE_STATE_SCRIPT } from '@zukhruf/docker-lease';

import { ENGINE_SCRIPT } from './engine-script.ts';
import { KEEPER_LABEL, REQUEST_LABEL } from './labels.ts';

/** The start of the name by which users find a keeper. The hash of the request follows. */
export const KEEPER_NAME = 'zukhruf-docker-reaper-keeper-';

/** The start of the name of a shared container. The id of its keeper follows. */
export const SHARED_NAME = 'zukhruf-docker-reaper-shared-';

/**
 * The program of a keeper, for BusyBox `sh` with the Docker CLI. `$REQUEST` is
 * the hash of the request. Its end ends the shared container (ADR 0003). It
 * must not be process 1, which has to wait for a job to collect the ended
 * processes of the shared container: a shell that waits in `read` collects none.
 */
export const KEEPER_SCRIPT = String.raw`
${LEASE_STATE_SCRIPT}

${ENGINE_SCRIPT}

# An engine that cannot be reached any more restarted and cut every user. More
# than one try, because a busy engine can refuse a connection too.
reach() {
  docker version > /dev/null 2>&1 && return
  for try in 1 2; do
    sleep 1
    docker version > /dev/null 2>&1 && return
  done
  exit 1
}

open() { watch --filter event=die --filter event=destroy --filter "label=${REQUEST_LABEL}=$REQUEST"; }

# What waits for an event looks again after this.
broken() { sleep 1; reach; open; }

# ask <command>
# Puts its output in $answer. No answer is not the end of a user, so it asks again.
ask() {
  until answer=$("$@"); do
    sleep 1
    reach
  done
}

# users <first or all>
# The leases of the request that live. The keepers have its label too, so that
# the signal of the handshake comes out of the same stream.
users() {
  leases=$(docker container ls --no-trunc --filter "label=${REQUEST_LABEL}=$REQUEST" --format '{{if not (.Label "${KEEPER_LABEL}")}}{{.ID}}{{end}}') || return
  for lease in $leases; do
    state=$(lease_state "$lease") || return
    [ "$state" = living ] || continue
    echo "$lease"
    [ "$1" = all ] || return 0
  done
}

# until_ended <lease>
until_ended() {
  while ask lease_state "$1"; [ "$answer" = living ]; do
    next_event
    # One look answers all events that came before it.
    while read -r -t 0 <&3; do next_event; done
  done
}

# Writes the name that it gave up, and nothing when it had none any more.
give_up() {
  name=$(docker container inspect --format '{{.Name}}' "$self") || return
  [ "$name" = "/${KEEPER_NAME}ended-$self" ] || { docker container rename "$self" "${KEEPER_NAME}ended-$self" && echo "$name"; }
}

answer keeper
open

while ask users first; [ -n "$answer" ]; do until_ended "$answer"; done
# From here on no new user finds it. One that found it before has its lease on
# the engine since then, so this list has it. A user whose lease ended can still
# give it the name, and others can find it then: hence the loop.
while ask give_up; [ -n "$answer" ]; do
  ask users all
  for user in $answer; do until_ended "$user"; done
done
# The end of the keeper ends only a container that runs. Without force, this
# removes only one that never started.
docker container rm --volumes "${SHARED_NAME}$self" > /dev/null 2>&1
`;
