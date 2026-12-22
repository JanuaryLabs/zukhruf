import { LEASE_STATE_SCRIPT } from '@zukhruf/docker-lease';

import { OWNER_LABEL } from './labels.ts';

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

# insist <kind>/<name> <command>
# Runs the command until it succeeds: again at the next event that is for it,
# else after a pause that doubles. Its folder in /left has the last answer, and
# the pipe that the main program writes such an event to. The folder is also the
# claim that keeps a second look from the same work.
insist() (
  mkdir "/left/$1" 2> /dev/null || exit 0
  cd "/left/$1"
  mkfifo wake
  # Open in both directions, so that no end waits for the other.
  exec 3<> wake
  name=$1 pause=1
  shift
  until "$@" > answer 2>&1; do
    echo "$name left, again in $pause s" >&4
    if read -r -t "$pause" event <&3; then
      echo "$name left, again at the event: $event" >&4
    else
      pause=$((pause * 2))
    fi
    # One try answers all events that came before it.
    while read -r -t 0 <&3; do read -r event <&3; done
  done
  rm -rf "/left/$name"
  wait
)

# owned <kind>
owned() {
  case $1 in
    container) set -- container ls --all --no-trunc ;;
    volume) set -- volume ls ;;
    *) set -- "$1" ls --no-trunc ;;
  esac
  docker "$@" --quiet --filter "label=${OWNER_LABEL}=$OWNER"
}

# remove <kind> <filter of the containers that hold it> <id> <options of rm>
remove() {
  kind=$1 holds=$2 id=$3
  shift 3
  # Before the try, because a holder that goes after it must start the next one.
  { echo "$id"; docker container ls --all --quiet --no-trunc --filter "$holds=$id"; } > holders
  docker "$kind" rm "$@" "$id" && return
  # Another reaper can be faster. A missing object is an error only for a volume,
  # whose --force would also forget a volume that the engine could not delete.
  [ "$kind" = volume ] && ids=$(owned volume) && ! echo "$ids" | grep -qxF "$id"
}

# look <kind> <filter of the containers that hold it> <options of rm>
look() {
  kind=$1 holds=$2
  shift 2
  ids=$(owned "$kind") || return
  while read -r id; do
    [ -z "$id" ] || insist "$kind/$id" remove "$kind" "$holds" "$id" "$@" &
  done << END
$ids
END
}

# All beside each other, so that a call that hangs holds back only its own object.
sweep() (
  insist "container/$OWNER" remove container id "$OWNER" --force --volumes &
  insist list/container look container id --force --volumes &
  insist list/network look network network --force &
  insist list/volume look volume volume &
  insist list/image look image ancestor --force &
  wait
)

report() {
  cd /left
  for left in */*; do
    # What went in the meantime has no answer file.
    answer=$(cat "$left/answer" 2> /dev/null) || continue
    [ -n "$answer" ] || answer='no answer'
    echo "$left: $answer"
  done
  exit 0
}

# The engine gives a container its id as the host name. The label does not tell
# this reaper from a second one of the same owner.
self=$(docker container ls --all --quiet --no-trunc --filter "id=$(hostname)" 2> /tmp/why) || fail "$(tr '\n' ' ' < /tmp/why)"
[ -n "$self" ] || fail 'the socket reaches an engine that does not run this reaper'
echo ${READY}

watch --filter event=die --filter event=destroy --filter "container=$self" --filter "container=$OWNER"
while state=$(lease_state "$OWNER") && [ "$state" = living ]; do next_event; done
# With no answer the owner can live, so the reaper begins again.
[ -n "$state" ] || exit 1

# The file outlives a restart of the reaper, so that the time does not begin again.
[ -f /ended ] || date +%s > /ended
rm -rf /left
mkdir -p /left/list /left/container /left/network /left/volume /left/image
trap report ALRM
{ sleep "$(($(cat /ended) + 600 - $(date +%s)))"; kill -ALRM $$; } &

watch --filter event=destroy --filter event=disconnect --filter event=delete
exec 4>&1
{
  # The engine can finish a create after its client is gone, so a second look
  # comes later. One comes without a wait for what is stuck.
  { sleep 2; sweep; } &
  sweep
  sleep 2
  sweep
  wait
  insist "container/$self" docker container rm --force --volumes "$self"
} &
while next_event; do
  # Only what waits for this object, or for a container that holds it, tries again.
  grep -lxsF "${'$'}{event##* }" /left/*/*/holders | while read -r holders; do
    echo "$event" 1<> "$(dirname "$holders")/wake"
  done
done
`;
