import { LEASE_LABEL } from './lease-container.ts';

/**
 * A function of the POSIX shell for a script that has the Docker CLI and
 * cannot import this package: `lease_state <id>`. It writes `living` when the
 * lease has an owner that lives, `dead` when it runs with no such owner, so
 * that only its removal ends it, and `ended` when it does not run or is gone.
 * When the engine does not tell, it writes nothing and fails: that is not the
 * end of an owner. A container that runs and is no lease is `living`. A living
 * owner loses its lease when the engine restarts, so open the events of the
 * container before a look that you wait on (ADR 0005).
 */
export const LEASE_STATE_SCRIPT = [
  'lease_state() {',
  // The CLI writes an empty line for an inspect that fails, so its output waits for its exit code.
  `  lease_state_read=$(docker container inspect --format '{{if not .State.Running}}ended{{else if and (index .Config.Labels "${LEASE_LABEL}") (not .ExecIDs)}}dead{{else}}living{{end}}' "$1" 2> /dev/null) && echo "$lease_state_read" && return`,
  // An inspect fails in the same way for a container that is gone and for an engine that does not answer. A list does not.
  '  lease_state_read=$(docker container ls --all --quiet --no-trunc --filter "id=$1") && [ -z "$lease_state_read" ] && echo ended',
  '}',
].join('\n');
