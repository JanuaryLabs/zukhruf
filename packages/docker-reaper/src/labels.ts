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

/** On a reaper. Its value is the id of the lease of its owner. It is not OWNER_LABEL, by which the reaper removes. */
export const REAPER_LABEL = 'dev.zukhruf.docker-reaper.reaper.v1';
