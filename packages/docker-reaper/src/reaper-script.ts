import { LEASE_STATE_SCRIPT } from '@zukhruf/docker-lease';

import { OWNER_LABEL, REAPER_LABEL } from './labels.ts';

/** The first line of a reaper that reached its engine. Any other first line says why it did not. */
export const READY = 'ready';

/**
 * The program of a reaper, for BusyBox `sh` with the Docker CLI. `$OWNER` is
 * the id of the lease of its owner. An exit with 1 makes the engine start it
 * again, with a new mount of the socket (ADR 0002).
 */
export const REAPER_SCRIPT = String.raw`
${LEASE_STATE_SCRIPT}

fail() { echo "$1"; exit 1; }

# Reads one event, with the options of read. The end of the stream is an event
# too, because kill -0 also finds a process that ended and that nobody collected.
next_event() {
  event=
  read -r "$@" event <&3
  [ "$event" != ended ] || exit 1
  [ -n "$event" ]
}

# Opens the events with these filters. The CLI does not tell when its stream
# stands, so the reaper sends itself a signal that does nothing until that
# signal comes out of the stream.
watch() {
  rm -f /events
  mkfifo /events
  { docker events --filter event=kill "$@" --format '{{.Action}} {{.Actor.ID}}'; echo ended; } > /events &
  exec 3< /events
  until [ "$event" = "kill $self" ]; do
    docker container kill --signal CONT "$self" > /dev/null
    next_event -t 1
  done
  event=
}

# A file in /left names an object, or a list, that did not end well, and has
# the last answer of the engine. remove <kind> <id> <options of rm>
remove() {
  kind=$1 id=$2
  shift 2
  echo 'no answer' > "/left/$kind $id"
  if answer=$(docker "$kind" rm "$@" "$id" 2>&1); then
    rm "/left/$kind $id"
  else
    echo "$answer" > "/left/$kind $id"
  fi
}

# remove_all <kind> <options of ls> <options of rm>
remove_all() {
  kind=$1 list=$2
  shift 2
  echo 'no answer' > "/left/list of $kind"
  if ids=$(docker "$kind" ls "$list" --filter "label=${OWNER_LABEL}=$OWNER" 2> "/tmp/$kind"); then
    rm "/left/list of $kind"
  else
    mv "/tmp/$kind" "/left/list of $kind"
  fi
  # An image with two tags is two times in its list.
  echo "$ids" | sort -u | {
    while read -r id; do [ -z "$id" ] || remove "$kind" "$id" "$@" & done
    wait
  }
}

# Succeeds when nothing is left. The containers go first, because they use the
# rest. The shell waits for a job, so that the alarm can end a call that hangs.
sweep() {
  rm -rf /left
  mkdir /left
  {
    remove container "$OWNER" --force --volumes &
    remove_all container -aq --force --volumes &
    wait
    remove_all network -q &
    remove_all volume -q &
    remove_all image -q --force &
    wait
  } &
  wait "$!"
  [ -z "$(ls /left)" ]
}

report() {
  cd /left
  for left in *; do echo "$left: $(cat "$left")"; done
  exit 0
}

self=$(docker container ls --all --quiet --no-trunc --filter "label=${REAPER_LABEL}=$OWNER" 2> /tmp/why) || fail "$(tr '\n' ' ' < /tmp/why)"
[ -n "$self" ] || fail 'the socket reaches an engine that does not run this reaper'
echo ${READY}

watch --filter event=die --filter event=destroy --filter "container=$self" --filter "container=$OWNER"
while state=$(lease_state "$OWNER") && [ "$state" = living ]; do next_event; done
# With no answer the owner can live, so the reaper begins again.
[ -n "$state" ] || exit 1

# The file outlives a restart of the reaper, so that the time does not begin again.
[ -f /ended ] || date +%s > /ended
trap report ALRM
{ sleep "$(($(cat /ended) + 600 - $(date +%s)))"; kill -ALRM $$; } &

# From here on any object that goes can be what a removal waits for.
watch --filter event=destroy --filter event=disconnect --filter event=delete
pause=1
# The engine can finish a create after its client is gone, so a second look comes later.
until sweep && sleep 2 && sweep; do
  if next_event -t "$pause"; then
    echo "$(ls /left | wc -l) left, again at the event: $event"
  else
    echo "$(ls /left | wc -l) left, again after $pause s"
    pause=$((pause * 2))
  fi
  # One look answers all events that came before it.
  while read -r -t 0 <&3; do next_event; done
done

docker container rm --force --volumes "$self"
`;
