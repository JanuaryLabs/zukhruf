// The pg-boss plans whose SQL the queue's writes port
// (node_modules/pg-boss/dist/plans.js). Each write names the plan it ports,
// so it waits for a lock as pg-boss does: a plan that pg-boss runs in locked()
// or transaction() waits 30 s, SET LOCAL lock_timeout = 30000
// (plans.js:4704-4716), and any other plan waits with no limit, as Postgres's
// default lock_timeout of 0 does. plan.test.ts checks each against pg-boss.
export const plans = [
  'cacheQueueStats',
  'cancelJobs',
  'completeJobs',
  'completeJobsWithOutputs',
  'create',
  'createQueue',
  'deadLetterJobsByIdWithOutputs',
  'deleteQueue',
  'deletion',
  'failJobsByHeartbeat',
  'failJobsById',
  'failJobsByIdWithOutputs',
  'failJobsByTimeout',
  'fetchNextJob',
  'getQueues',
  'insertJobs',
  'refreshQueueStats',
  'restoreJobs',
  'schedule',
  'sendScheduledJobs',
  'setRetainedCount',
  'touchJobs',
  'trySetCronTime',
  'trySetQueueDeletionTime',
  'trySetQueueMonitorTime',
  'unschedule',
  'updateQueue',
] as const;

export type Plan = (typeof plans)[number];

export const lockedPlans: ReadonlySet<Plan> = new Set<Plan>([
  'cacheQueueStats',
  'create',
  'createQueue',
  'deleteQueue',
  'deletion',
  'failJobsByHeartbeat',
  'failJobsByTimeout',
]);
