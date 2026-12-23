/** Where the container that removes a folder has the parent of it. */
export const PARENT = '/parent';

/**
 * The start of the name of that container. The name of the volume of the step
 * follows, so a step has one at a time, and the reaper finds the one that a
 * killed process never started.
 */
export const HELPER_NAME = 'zukhruf-docker-reaper-folder-';

/**
 * Removes the name `$1` in the parent, for BusyBox `sh`. Where root cannot
 * write to each folder, it makes the folders writable first. Not the files: one
 * with a hard link has the same mode at its other place. No link is followed.
 */
export const REMOVE_SCRIPT = `cd ${PARENT} && { rm -rf -- "$1" 2> /dev/null || { find "./$1" -type d -exec chmod u+rwx {} ";"; rm -rf -- "$1"; }; }`;
