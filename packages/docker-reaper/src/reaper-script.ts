import { LEASE_STATE_SCRIPT } from '@zukhruf/docker-lease';

import { ENGINE_SCRIPT, STOP_SIGNAL } from './engine-script.ts';
import { HELPER_NAME, PARENT, REMOVE_SCRIPT } from './folder-helper.ts';
import {
  KEEPER_LABEL,
  OWNER_LABEL,
  OWNER_LEASE_LABEL,
  REAPER_LABEL,
  SHARED_LABEL,
  STEP_COMMAND_LABEL,
  STEP_CONTAINER_LABEL,
  STEP_FOLDER_LABEL,
  STEP_LABEL,
  STEP_NUMBER_LABEL,
} from './labels.ts';

export const RESTART_POLICY = {
  Name: 'on-failure',
  MaximumRetryCount: 3,
} as const;

/**
 * The program of a reaper, for BusyBox `sh` with the Docker CLI. `$OWNER` is
 * the id of the lease of its owner. An exit with 1 makes the engine start it
 * again, with a new mount of the socket (ADR 0002).
 */
export const REAPER_SCRIPT = String.raw`
${LEASE_STATE_SCRIPT}

${ENGINE_SCRIPT}

# The engine starts the reaper again, with a new mount of the socket.
broken() { exit 1; }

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

# Writes "<owner> <image>" for the images of all owners to /images. A list of
# images costs the engine ten times one of containers, so a reaper has one, for
# its own work and for the look for orphans. Only this list cannot write a label.
list_images() {
  images=$(docker image ls --quiet --no-trunc --filter label=${OWNER_LABEL}) || return
  : > /images.new
  [ -z "$images" ] || docker image inspect --format '{{index .Config.Labels "${OWNER_LABEL}"}} {{.Id}}' $images > /images.new || return
  mv /images.new /images
}

# images_of <owner>
images_of() { sed -n "s/^$1 //p" /images; }

# owned <kind>
owned() {
  case $1 in
    container) set -- container ls --all --no-trunc ;;
    volume) set -- volume ls ;;
    # The containers of the steps, each once for each step.
    step) docker volume ls --filter "label=${STEP_LABEL}=$OWNER" --filter label=${STEP_CONTAINER_LABEL} --format '{{.Label "${STEP_CONTAINER_LABEL}"}}'; return ;;
    # The steps that remove a folder.
    folder) docker volume ls --quiet --filter "label=${STEP_LABEL}=$OWNER" --filter label=${STEP_FOLDER_LABEL}; return ;;
    image) list_images && images_of "$OWNER"; return ;;
    *) set -- "$1" ls --no-trunc ;;
  esac
  docker "$@" --quiet --filter "label=${OWNER_LABEL}=$OWNER"
}

# remove <id> <kind> <filter of the containers that hold it> <options of rm>
remove() {
  id=$1 kind=$2 holds=$3
  shift 3
  # Before the try, because a holder that goes after it must start the next one.
  { echo "$id"; docker container ls --all --quiet --no-trunc --filter "$holds=$id"; } > holders
  docker "$kind" rm "$@" "$id" && return
  # Another reaper can be faster. A missing object is an error only for a volume,
  # whose --force would also forget a volume that the engine could not delete.
  [ "$kind" = volume ] && ids=$(owned volume) && ! echo "$ids" | grep -qxF "$id"
}

# remove_network <id>
# A container of another owner can stay on the network for as long as it runs, so
# it is disconnected. One of $OWNER goes, and its end starts the next try.
remove_network() {
  remove "$1" network network --force && return
  mine=$(owned container) || return
  # The engine lists an endpoint with no sandbox by "ep-" and its own id, and
  # only the name leads to its container then.
  endpoints=$(docker network inspect --format '{{range $key, $endpoint := .Containers}}{{println $key $endpoint.Name}}{{end}}' "$1") || return
  echo "$endpoints" | while read -r container name; do
    case $container in ep-*) container=$name ;; esac
    # What fails here holds the network, and the removal says so.
    [ -z "$container" ] || echo "$mine" | grep -qxF "$container" || docker network disconnect --force "$1" "$container"
  done
  remove "$1" network network --force
}

# look <kind> <command> <more arguments of it>
# Insists on the command for each object of the kind.
look() {
  kind=$1 command=$2
  shift 2
  ids=$(owned "$kind") || return
  while read -r id; do
    [ -z "$id" ] || insist "$kind/$id" "$command" "$id" "$@" &
  done << END
$ids
END
}

# stopped <container>
# Whether it stays on the engine and does not run, so that no command can run in
# it. One with AutoRemove is about to go, and its end is the end of its steps.
stopped() {
  state=$(docker container inspect --format '{{.State.Status}} {{.HostConfig.AutoRemove}}' "$1") || return
  case $state in 'exited false'|'created false'|'dead false') return 0 ;; esac
  return 1
}

# undo <container>
# Runs the undo steps of $OWNER in it, the last one first, until one fails. The
# steps of a stopped container stay for a later reaper: the container can start
# again with the change in it.
undo() {
  container=$1
  echo "$container" > holders
  steps=$(docker volume ls --filter "label=${STEP_LABEL}=$OWNER" --filter "label=${STEP_CONTAINER_LABEL}=$container" --format '{{.Label "${STEP_NUMBER_LABEL}"}} {{.Name}}') || return
  echo "$steps" | sort -nr | while read -r _ step && [ -n "$step" ]; do
    echo "undo step $step:"
    # The sign at the end keeps the line breaks that $( ) would cut.
    command=$(docker volume inspect --format '{{index .Labels "${STEP_COMMAND_LABEL}"}}' "$step" && echo x) || exit
    eval "set -- ${'$'}{command%??}"
    # A container that is gone took the change with it.
    docker exec "$container" "$@" || { found=$(docker container ls --all --quiet --filter "id=$container") && [ -z "$found" ]; } || {
      stopped "$container" && exit 0
      exit 1
    }
    docker volume rm "$step" || exit
  done
}

# folder <step>
# Removes the folder of this undo step once no container of $OWNER is left that
# can write to it. In a shell of its own, because insist has variables too.
folder() (
  step=$1
  # Before the look, because a container that goes after it must start the next try.
  owned container > holders && containers=$(owned container) || exit
  [ -z "$containers" ] || { echo "waits for the end of these containers: $containers"; exit 1; }
  # A disposal can be faster.
  steps=$(owned folder) || exit
  echo "$steps" | grep -qxF "$step" || exit 0
  # The sign at the end keeps the line breaks that $( ) would cut, here and below.
  path=$(docker volume inspect --format '{{index .Labels "${STEP_FOLDER_LABEL}"}}' "$step" && echo x) || exit
  path=${'$'}{path%??}
  # As HostFolder of folder-step.ts decides: a drive letter says that the host is
  # Windows, and the label then has only backslashes.
  case "$path" in
    [A-Za-z]:\\*)
      parent=${'$'}{path%\\*}
      name=${'$'}{path##*\\}
      # A drive without its slash is no absolute path.
      case "$parent" in ?:) parent="$parent\\" ;; esac ;;
    *)
      parent=${'$'}{path%/*}
      name=${'$'}{path##*/} ;;
  esac
  # --mount reads CSV, where a quote is written twice.
  quoted=$(printf %s "$parent" | sed 's/"/""/g' && echo x)
  quoted=${'$'}{quoted%x}
  # One that a process or a reaper left when it was killed. Without force, because
  # one that runs does the work.
  docker container rm "${HELPER_NAME}$step" > /dev/null 2>&1
  image=$(docker container inspect --format '{{.Image}}' "$self") || exit
  # Not --volume, which would make a parent that is missing. Not recursive, so
  # that what is mounted in the folder keeps its content.
  result=$(docker run --rm --name "${HELPER_NAME}$step" --network none --mount "type=bind,\"src=${'$'}{quoted:-/}\",dst=${PARENT},bind-recursive=disabled" --entrypoint sh "$image" -c '${REMOVE_SCRIPT}' sh "$name" 2>&1)
  code=$?
  case "$code $result" in
    # The folder went with its parent, or was never there.
    '0 '*|'125 '*'bind source path does not exist'*) docker volume rm "$step" ;;
    *) echo "$path: $result"; exit 1 ;;
  esac
)

# All beside each other, so that a call that hangs holds back only its own object.
sweep() (
  insist "container/$OWNER" remove "$OWNER" container id --force --volumes &
  insist list/container look container remove container id --force --volumes &
  insist list/network look network remove_network &
  insist list/volume look volume remove volume volume &
  insist list/step look step undo &
  insist list/folder look folder folder &
  wait
)

# Each owner that an object other than an image names, or a reaper that ended or
# never started. One that runs works, and one that removes itself left nothing
# but steps of stopped containers, which name no owner until they can run.
owners() {
  docker container ls --all --filter label=${OWNER_LABEL} --format '{{.Label "${OWNER_LABEL}"}}'
  docker network ls --filter label=${OWNER_LABEL} --format '{{.Label "${OWNER_LABEL}"}}'
  docker volume ls --filter label=${OWNER_LABEL} --format '{{.Label "${OWNER_LABEL}"}}'
  idle=$(docker container ls --all --no-trunc --quiet --filter status=exited --filter status=created --filter status=dead) &&
    docker volume ls --filter label=${STEP_LABEL} --format '{{.Label "${STEP_LABEL}"}} {{.Label "${STEP_CONTAINER_LABEL}"}}' | while read -r owner container; do
      [ -n "$container" ] && echo "$idle" | grep -qxF "$container" || echo "$owner"
    done
  docker container ls --all --filter status=created --filter status=exited --filter label=${REAPER_LABEL} --format '{{.Label "${REAPER_LABEL}"}}'
}

# has_image <owner>
# Whether one of its images is still there, also when others are gone.
has_image() {
  images=$(images_of "$1") && [ -n "$images" ] && [ -n "$(docker image inspect --format '{{.Id}}' $images)" ]
}

# start_reaper <owner>
# Gives an owner that ended a reaper of its own, unless one works for it. That
# one worker is why a command that hangs is not started again by each reaper.
# No answer counts as an owner that lives.
start_reaper() (
  state=$(lease_state "$1") && [ "$state" != living ] || exit
  reapers=$(docker container ls --quiet --filter "label=${REAPER_LABEL}=$1" --filter status=running --filter status=restarting) && [ -z "$reapers" ] || exit
  # A reaper that ended since the list was made left nothing. One more for its
  # owner would be found by the others in the same way, and so on without an end.
  owners | grep -qxF "$1" || has_image "$1" || exit
  # Without force, so that it fails for a reaper that started since the look.
  docker container ls --all --quiet --filter "label=${REAPER_LABEL}=$1" | xargs -r docker container rm --volumes || exit
  # The name lets only one of two reapers succeed that come here at once. The
  # mounts of this reaper have the socket that works.
  image=$(docker container inspect --format '{{.Image}}' "$self") &&
    reaper=$(docker container create --name "zukhruf-docker-reaper-$1" --label "${REAPER_LABEL}=$1" --env "OWNER=$1" --network none --volumes-from "$self" --restart ${RESTART_POLICY.Name}:${RESTART_POLICY.MaximumRetryCount} --stop-signal ${STOP_SIGNAL} --entrypoint sh "$image" "$0") &&
    docker container cp "$0" "$reaper:$0" &&
    docker container start "$reaper"
)

# The leases that no object names. Without force, because an owner that starts
# can have one of them. One that runs with no exec stays for the same reason:
# lease_state calls it dead too.
unnamed() {
  docker container ls --all --quiet --filter label=${OWNER_LEASE_LABEL} --filter status=created --filter status=exited | xargs -r docker container rm --volumes
}

# What never started, and nobody is left to start it: a keeper whose first user
# ended, and a shared container whose keeper is gone.
unstarted() {
  {
    docker container ls --all --no-trunc --filter label=${KEEPER_LABEL} --filter status=created --format '{{.ID}} {{.Label "${KEEPER_LABEL}"}}'
    docker container ls --all --no-trunc --filter label=${SHARED_LABEL} --filter status=created --format '{{.ID}} {{.Label "${SHARED_LABEL}"}}'
  } | while read -r id starter; do
    state=$(lease_state "$starter") && [ "$state" != living ] && docker container rm --volumes "$id"
  done
}

# Reads owners. Beside each other, so that no answer about one owner holds back
# only that one.
start_reapers() {
  sort -u | {
    while read -r id; do [ -z "$id" ] || start_reaper "$id" & done
    wait
  }
}

# What other owners left, but for their images. A later reaper takes what stays.
orphans() {
  unnamed &
  unstarted &
  owners | start_reapers
  wait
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

# The label does not tell this reaper from a second one of the same owner, so it
# finds itself by its id.
answer reaper

watch --filter event=die --filter event=destroy --filter "container=$self" --filter "container=$OWNER"
while state=$(lease_state "$OWNER") && [ "$state" = living ]; do next_event; done
# With no answer the owner can live, so the reaper begins again.
[ -n "$state" ] || exit 1

# The file outlives a restart of the reaper, so that the time does not begin again.
[ -f /ended ] || date +%s > /ended
rm -rf /left
mkdir -p /left/list /left/container /left/network /left/volume /left/image /left/step /left/folder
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
  # As late as the second look, because there is only one list.
  { sleep 2; insist list/image look image remove image ancestor --force; } &
  images=$!
  sweep
  sleep 2
  sweep
  wait "$second"
  wait "$images"
  cut -d ' ' -f 1 /images | start_reapers > /dev/null 2>&1 &
  others=$!
  # An engine that gives no answer about an orphan would else keep each reaper.
  { sleep 10; kill "$orphans" "$others"; } 2> /dev/null &
  wait "$orphans"
  wait "$others"
  insist "container/$self" docker container rm --force --volumes "$self"
} &
while next_event; do
  # Only what waits for this object, or for a container that holds it, tries again.
  grep -lxsF "${'$'}{event##* }" /left/*/*/holders | while read -r holders; do
    echo "$event" 1<> "$(dirname "$holders")/wake"
  done
done
`;
