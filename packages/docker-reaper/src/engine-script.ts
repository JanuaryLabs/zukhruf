/** The first line of a program that reached its engine. Any other first line says why it did not. */
export const READY = 'ready';

/** Of the container of a program, so that a stop of the engine does not wait for it. */
export const STOP_SIGNAL = 'SIGKILL';

/**
 * What the program of a reaper and the one of a keeper both need, for BusyBox
 * `sh` with the Docker CLI. Each defines `broken`, which runs when the stream
 * of events ended.
 */
export const ENGINE_SCRIPT = String.raw`
fail() { echo "$1"; exit 1; }

# answer <what this container is>
# Finds this container through the socket, which proves that the socket reaches
# the engine that runs it. The engine gives a container its id as the host name.
answer() {
  self=$(docker container ls --all --quiet --no-trunc --filter "id=$(hostname)" 2> /tmp/why) || fail "$(tr '\n' ' ' < /tmp/why)"
  [ -n "$self" ] || fail "the socket reaches an engine that does not run this $1"
  echo ${READY}
}

# Reads one event, with the options of read. The end of the stream is an event
# too, because kill -0 also finds a process that ended and that nobody collected.
next_event() {
  event=
  read -r "$@" event <&3
  [ "$event" != ended ] || broken
  [ -n "$event" ]
}

# Opens the events with these filters. The CLI does not tell when its stream
# stands, so the program sends itself a signal that does nothing until that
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
`;
