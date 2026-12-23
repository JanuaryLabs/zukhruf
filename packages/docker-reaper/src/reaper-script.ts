import { LEASE_STATE_SCRIPT } from '@zukhruf/docker-lease';

import { OWNER_LABEL, OWNER_LEASE_LABEL, REAPER_LABEL } from './labels.ts';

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

# Each owner that an object or a reaper names.
owners() {
  docker container ls --all --filter label=${OWNER_LABEL} --format '{{.Label "${OWNER_LABEL}"}}'
  docker network ls --filter label=${OWNER_LABEL} --format '{{.Label "${OWNER_LABEL}"}}'
  docker volume ls --filter label=${OWNER_LABEL} --format '{{.Label "${OWNER_LABEL}"}}'
  # Only the list of images cannot write a label.
  docker image ls --quiet --no-trunc --filter label=${OWNER_LABEL} | xargs -r docker image inspect --format '{{index .Config.Labels "${OWNER_LABEL}"}}'
  docker container ls --all --filter label=${REAPER_LABEL} --format '{{.Label "${REAPER_LABEL}"}}'
}

# bury <kind> <options of rm>
# Tries each object of the owner once, and succeeds when none is left.
bury() {
  kind=$1
  shift
  ids=$(owned "$kind") || return
  [ -n "$ids" ] || return 0
  while read -r id; do
    docker "$kind" rm "$@" "$id"
  done << END
$ids
END
  ids=$(owned "$kind") && [ -z "$ids" ]
}

# Removes what is left of $OWNER, when it ended and has no reaper. No answer
# counts as an owner that lives.
orphan() (
  state=$(lease_state "$OWNER") && [ "$state" != living ] || exit
  reapers=$(docker container ls --quiet --filter "label=${REAPER_LABEL}=$OWNER" --filter status=running --filter status=restarting) && [ -z "$reapers" ] || exit
  stays=
  bury container --force --volumes || stays=1
  docker container rm --force --volumes "$OWNER" || stays=1
  bury network --force || stays=1
  bury volume || stays=1
  bury image --force || stays=1
  # The log of a stopped reaper is the only record of what stays.
  [ -z "$stays" ] || exit
  docker container ls --all --quiet --filter "label=${REAPER_LABEL}=$OWNER" | xargs -r docker container rm --volumes
)

# The leases that no object names. Without force, because an owner that starts
# can have one of them. One that runs with no exec stays for the same reason:
# lease_state calls it dead too.
unnamed() {
  docker container ls --all --quiet --filter label=${OWNER_LEASE_LABEL} --filter status=created --filter status=exited | xargs -r docker container rm --volumes
}

# What other owners left. A later reaper takes what stays. In a random order,
# so that one that hangs does not stand before the same others in each reaper.
orphans() {
  { owners; echo unnamed; } | sort -u | shuf | while read -r OWNER; do
    if [ "$OWNER" = unnamed ]; then unnamed; else orphan; fi
  done
}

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
  second=$!
  orphans > /dev/null 2>&1 &
  orphans=$!
  sweep
  sleep 2
  sweep
  wait "$second"
  # An orphan that hangs would else keep each reaper of the engine. The engine
  # finishes a removal whose client is gone, and the next reaper takes the rest.
  { sleep 10; kill "$orphans"; } 2> /dev/null &
  wait "$orphans"
  insist "container/$self" docker container rm --force --volumes "$self"
} &
while next_event; do
  # Only what waits for this object, or for a container that holds it, tries again.
  grep -lxsF "${'$'}{event##* }" /left/*/*/holders | while read -r holders; do
    echo "$event" 1<> "$(dirname "$holders")/wake"
  done
done
`;
