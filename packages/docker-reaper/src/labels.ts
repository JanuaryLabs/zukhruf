/**
 * On each object of an owner. Its value is the id of the lease of the owner.
 * The number in each key is the protocol of the package, so a reaper never
 * judges an owner of a form that it does not know (ADR 0002).
 */
export const OWNER_LABEL = 'dev.zukhruf.docker-reaper.owner.v1';

/**
 * On the lease of an owner, which cannot name itself. It tells that lease from
 * the ones of other users of `@zukhruf/docker-lease`.
 */
export const OWNER_LEASE_LABEL = 'dev.zukhruf.docker-reaper.owner-lease.v1';

/** On the lease and the reaper of an owner. Its value names the start that made them, for its guard (ADR 0005). */
export const START_LABEL = 'dev.zukhruf.docker-reaper.start.v1';

/** On a reaper. Its value is the id of the lease of its owner. It is not OWNER_LABEL, by which the reaper removes. */
export const REAPER_LABEL = 'dev.zukhruf.docker-reaper.reaper.v1';

/**
 * On the volume of an undo step. Its value is the id of the lease of its
 * owner. It is not OWNER_LABEL, because the removal of the volumes of an owner
 * must not take a step that did not run.
 */
export const STEP_LABEL = 'dev.zukhruf.docker-reaper.step.v1';

/** The id of the container that the command of a step runs in. */
export const STEP_CONTAINER_LABEL =
  'dev.zukhruf.docker-reaper.step-container.v1';

/** The command of a step, as arguments that are quoted for the shell. */
export const STEP_COMMAND_LABEL = 'dev.zukhruf.docker-reaper.step-command.v1';

/** The folder of the engine's host that a step removes, as an absolute path. A step has this one or the label of a container. */
export const STEP_FOLDER_LABEL = 'dev.zukhruf.docker-reaper.step-folder.v1';

/** Counts up in the owner, because the last step of a container is undone first. */
export const STEP_NUMBER_LABEL = 'dev.zukhruf.docker-reaper.step-number.v1';

/** On the lease of a user of a shared container and on its keeper. Its value is the hash that names the request. */
export const REQUEST_LABEL = 'dev.zukhruf.docker-reaper.request.v1';

/** On a keeper. Its value is the id of the lease of the user that made it, without whom nobody starts it. */
export const KEEPER_LABEL = 'dev.zukhruf.docker-reaper.keeper.v1';

/** On a shared container. Its value is the id of its keeper, without which nobody starts it. */
export const SHARED_LABEL = 'dev.zukhruf.docker-reaper.shared.v1';
