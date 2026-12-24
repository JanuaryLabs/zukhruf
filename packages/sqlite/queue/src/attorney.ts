import assert from 'node:assert';

import {
  type Clock,
  type JobAttempt,
  type SendOptions,
  systemClock,
} from 'pg-boss';

import { isGiven } from './is-given.ts';
import type { TimekeeperConfig } from './timekeeper.ts';
import * as Uuid from './uuid.ts';

// The supervisor's timers, in seconds (node_modules/pg-boss/dist/attorney.js:
// 661-673).
export type SuperviseIntervals = {
  superviseIntervalSeconds: number;
  maintenanceIntervalSeconds: number;
  monitorIntervalSeconds: number;
  queueCacheIntervalSeconds: number;
};

// pg-boss's argument validation (node_modules/pg-boss/dist/attorney.js,
// 12.39.0). pg-boss ships no exports map, so these are module-private there:
// each assert is ported by citation and proven equal by the parity suite.
// pg-boss compares raw values (`config.x >= 1`); `Number(value) >= n` keeps
// JavaScript's relational coercion for primitives without widening types.

// attorney.js:5
export const MAX_EXPIRATION_HOURS = 24;

// attorney.js:6
export const MAX_JOB_EXPIRATION_DAYS = 14;

// attorney.js:7
export const MIN_POLLING_INTERVAL_MS = 500;

// attorney.js:433
const clockMethods = [
  'now',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
] as const;

// attorney.js:434-442
export function applyClockConfig(clock: Clock | undefined): Clock {
  if (!clock) {
    return systemClock;
  }
  for (const method of clockMethods) {
    assert(
      typeof clock[method] === 'function',
      `configuration assert: clock must implement ${method}()`,
    );
  }
  return clock;
}

// attorney.js:662-674, in that order: each at least a second, at most a
// day, 60 s when unset except maintenance's day. pg-boss writes the
// defaults onto its config; they are returned here.
export function applyOpsConfig(config: object): SuperviseIntervals {
  const day = MAX_EXPIRATION_HOURS * 60 * 60;
  return {
    superviseIntervalSeconds: opsInterval(
      config,
      'superviseIntervalSeconds',
      60,
    ),
    maintenanceIntervalSeconds: opsInterval(
      config,
      'maintenanceIntervalSeconds',
      day,
    ),
    monitorIntervalSeconds: opsInterval(config, 'monitorIntervalSeconds', 60),
    queueCacheIntervalSeconds: opsInterval(
      config,
      'queueCacheIntervalSeconds',
      60,
    ),
  };
}

function opsInterval(config: object, key: string, fallback: number): number {
  const value = readKey(config, key);
  assert(
    !(key in config) || Number(value) >= 1,
    `configuration assert: ${key} must be at least every second`,
  );
  const seconds = Number(value) || fallback;
  assert(
    seconds / 60 / 60 <= MAX_EXPIRATION_HOURS,
    `configuration assert: ${key} cannot exceed ${MAX_EXPIRATION_HOURS} hours`,
  );
  return seconds;
}

// attorney.js:707-714, in that order. clockMonitorIntervalSeconds is
// validated only: it paces pg-boss's clock-skew read, and SQLite's clock is
// the database clock.
export function applyScheduleConfig(config: object): TimekeeperConfig {
  scheduleInterval(config, 'clockMonitorIntervalSeconds', {
    max: 600,
    range: 'between 1 second and 10 minutes',
    fallback: 600,
  });
  return {
    cronMonitorIntervalSeconds: scheduleInterval(
      config,
      'cronMonitorIntervalSeconds',
      { max: 45, range: 'between 1 and 45 seconds', fallback: 30 },
    ),
    cronWorkerIntervalSeconds: scheduleInterval(
      config,
      'cronWorkerIntervalSeconds',
      { max: 45, range: 'between 1 and 45 seconds', fallback: 5 },
    ),
  };
}

function scheduleInterval(
  config: object,
  key: string,
  bounds: { max: number; range: string; fallback: number },
): number {
  const value = readKey(config, key);
  assert(
    !(key in config) || (Number(value) >= 1 && Number(value) <= bounds.max),
    `configuration assert: ${key} must be ${bounds.range}`,
  );
  return Number(value) || bounds.fallback;
}

// attorney.js:469. warningSlowQuerySeconds and warningRetentionDays (446-449)
// configure warnings this queue never raises or persists.
export function validateWarningConfig(config: object): void {
  assert(
    !('warningQueueSize' in config) ||
      Number(readKey(config, 'warningQueueSize')) >= 1,
    'configuration assert: warningQueueSize must be at least 1',
  );
}

// attorney.js:639-661: a worker's poll and notify-backstop intervals in ms.
// pg-boss writes them onto the options object; they are returned here.
function applyPollingInterval(config: object): {
  pollingInterval: number;
  notifyPollingInterval: number;
} {
  const minimum = MIN_POLLING_INTERVAL_MS;
  const pollingSeconds = readKey(config, 'pollingIntervalSeconds');
  assert(
    !('pollingIntervalSeconds' in config) ||
      Number(pollingSeconds) >= minimum / 1000,
    `configuration assert: pollingIntervalSeconds must be at least every ${minimum}ms`,
  );
  const pollingInterval =
    'pollingIntervalSeconds' in config ? Number(pollingSeconds) * 1000 : 2000;
  const notifySeconds = readKey(config, 'notifyPollingIntervalSeconds');
  assert(
    !('notifyPollingIntervalSeconds' in config) ||
      Number(notifySeconds) >= minimum / 1000,
    `configuration assert: notifyPollingIntervalSeconds must be at least every ${minimum}ms`,
  );
  let notifyPollingInterval = Math.max(30000, pollingInterval);
  if ('notifyPollingIntervalSeconds' in config) {
    notifyPollingInterval = Number(notifySeconds) * 1000;
    assert(
      notifyPollingInterval >= pollingInterval,
      'configuration assert: notifyPollingIntervalSeconds must be at least pollingIntervalSeconds',
    );
  }
  const burstWhenReadyExceeds = readKey(config, 'burstWhenReadyExceeds');
  assert(
    !('burstWhenReadyExceeds' in config) ||
      (Number.isInteger(burstWhenReadyExceeds) &&
        Number(burstWhenReadyExceeds) >= 1),
    'configuration assert: burstWhenReadyExceeds must be an integer >= 1',
  );
  assert(
    !('burstWhenBatchFull' in config) ||
      typeof config.burstWhenBatchFull === 'boolean',
    'configuration assert: burstWhenBatchFull must be a boolean',
  );
  return { pollingInterval, notifyPollingInterval };
}

// attorney.js:358-384. pg-boss checks a copy of the options and writes the
// poll intervals onto it; they are returned here instead. Its check of
// `priority` (375) is left out: the option is gone (ADR 0011).
export function checkWorkArgs(
  name: unknown,
  args: readonly unknown[],
): { pollingInterval: number; notifyPollingInterval: number } {
  assert(isGiven(name), 'queue name is required');
  let options: unknown;
  let callback: unknown;
  if (args.length === 1) {
    callback = args[0];
    options = {};
  } else if (args.length > 1) {
    options = isGiven(args[0]) ? args[0] : {};
    callback = args[1];
  }
  assert(typeof callback === 'function', 'expected callback to be a function');
  assert(typeof options === 'object', 'expected config to be an object');
  const config: object = { ...options };
  const intervals = applyPollingInterval(config);
  const read = (key: string) => readKey(config, key);
  assert(
    !('batchSize' in config) ||
      (Number.isInteger(read('batchSize')) && Number(read('batchSize')) >= 1),
    'batchSize must be an integer > 0',
  );
  assert(
    !('includeMetadata' in config) ||
      typeof read('includeMetadata') === 'boolean',
    'includeMetadata must be a boolean',
  );
  assert(
    !('localConcurrency' in config) ||
      (Number.isInteger(read('localConcurrency')) &&
        Number(read('localConcurrency')) >= 1),
    'localConcurrency must be an integer >= 1',
  );
  assert(
    !('perJobResults' in config) || typeof read('perJobResults') === 'boolean',
    'perJobResults must be a boolean',
  );
  assert(
    !('transactional' in config) || typeof read('transactional') === 'boolean',
    'transactional must be a boolean',
  );
  validatePriorityRangeConfig(config);
  validateGroupConcurrencyConfig(config);
  validateHeartbeatRefreshConfig(config);
  validateTransactionalConfig(config);
  return intervals;
}

// attorney.js:402-409. pg-boss does not check groupConcurrency or
// ignoreGroups here. Its check of `priority` (406) is left out: the option
// is gone (ADR 0011).
export function checkFetchArgs(name: unknown, options: object): void {
  assert(isGiven(name), 'missing queue name');
  const read = (key: string) => readKey(options, key);
  assert(
    !('batchSize' in options) ||
      (Number.isInteger(read('batchSize')) && Number(read('batchSize')) >= 1),
    'batchSize must be an integer > 0',
  );
  assert(
    !('includeMetadata' in options) ||
      typeof read('includeMetadata') === 'boolean',
    'includeMetadata must be a boolean',
  );
  assert(
    !('ignoreStartAfter' in options) ||
      typeof read('ignoreStartAfter') === 'boolean',
    'ignoreStartAfter must be a boolean',
  );
  validatePriorityRangeConfig(options);
}

// pg-boss reads options as plain properties, inherited ones included.
function readKey(config: object, key: string): unknown {
  return key in config ? Reflect.get(config, key) : undefined;
}

// attorney.js:321-331
function validatePriorityRangeConfig(config: object): void {
  const minPriority = readKey(config, 'minPriority');
  const maxPriority = readKey(config, 'maxPriority');
  if (minPriority !== undefined) {
    assert(Number.isInteger(minPriority), 'minPriority must be an integer');
  }
  if (maxPriority !== undefined) {
    assert(Number.isInteger(maxPriority), 'maxPriority must be an integer');
  }
  if (minPriority !== undefined && maxPriority !== undefined) {
    assert(
      Number(minPriority) <= Number(maxPriority),
      'minPriority must be <= maxPriority',
    );
  }
}

// attorney.js:332-342
function validateGroupConcurrencyConfig(config: object): void {
  const groupConcurrency = readKey(config, 'groupConcurrency');
  const localGroupConcurrency = readKey(config, 'localGroupConcurrency');
  const hasGlobal = groupConcurrency != null;
  const hasLocal = localGroupConcurrency != null;
  assert(
    !(hasGlobal && hasLocal),
    'cannot specify both groupConcurrency and localGroupConcurrency - choose one',
  );
  if (hasGlobal) {
    validateGroupConcurrencyValue(groupConcurrency, 'groupConcurrency');
  }
  if (hasLocal) {
    validateGroupConcurrencyValue(
      localGroupConcurrency,
      'localGroupConcurrency',
    );
    validateLocalGroupConcurrencyLimit(
      localGroupConcurrency,
      readKey(config, 'localConcurrency'),
    );
  }
}

// attorney.js:307-320
function validateGroupConcurrencyValue(value: unknown, name: string): void {
  if (typeof value === 'number') {
    assert(
      Number.isInteger(value) && value >= 1,
      `${name} must be an integer >= 1`,
    );
    return;
  }
  assert(
    typeof value === 'object' && value !== null,
    `${name} must be a number or an object with { default, tiers? }`,
  );
  const fallback = readKey(value, 'default');
  assert(
    Number.isInteger(fallback) && Number(fallback) >= 1,
    `${name}.default must be an integer >= 1`,
  );
  const tiers = readKey(value, 'tiers');
  if (isGiven(tiers)) {
    assert(typeof tiers === 'object', `${name}.tiers must be an object`);
    for (const [tier, limit] of Object.entries(tiers)) {
      assert(
        typeof tier === 'string' && tier.length > 0,
        `${name} tier keys must be non-empty strings`,
      );
      assert(
        Number.isInteger(limit) && Number(limit) >= 1,
        `${name}.tiers["${tier}"] must be an integer >= 1`,
      );
    }
  }
}

// attorney.js:343-357
function validateLocalGroupConcurrencyLimit(
  localGroupConcurrency: unknown,
  localConcurrency: unknown,
): void {
  const effective: unknown = localConcurrency ?? 1;
  if (typeof localGroupConcurrency === 'number') {
    assert(
      localGroupConcurrency <= Number(effective),
      `localGroupConcurrency (${localGroupConcurrency}) cannot exceed localConcurrency (${String(effective)})`,
    );
  } else if (
    typeof localGroupConcurrency === 'object' &&
    localGroupConcurrency !== null
  ) {
    const fallback = readKey(localGroupConcurrency, 'default');
    assert(
      Number(fallback) <= Number(effective),
      `localGroupConcurrency.default (${String(fallback)}) cannot exceed localConcurrency (${String(effective)})`,
    );
    const tiers = readKey(localGroupConcurrency, 'tiers');
    if (typeof tiers === 'object' && tiers !== null) {
      for (const [tier, limit] of Object.entries(tiers)) {
        assert(
          Number(limit) <= Number(effective),
          `localGroupConcurrency.tiers["${tier}"] (${String(limit)}) cannot exceed localConcurrency (${String(effective)})`,
        );
      }
    }
  }
}

// attorney.js:404-408
function validateHeartbeatRefreshConfig(config: object): void {
  const refresh = readKey(config, 'heartbeatRefreshSeconds');
  if (refresh == null) {
    return;
  }
  assert(
    typeof refresh === 'number' && refresh > 0,
    'heartbeatRefreshSeconds must be a number > 0',
  );
}

// attorney.js:389
const MAX_TRANSACTION_TIMEOUT_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

// attorney.js:390-401
function validateTransactionalConfig(config: object): void {
  const timeout = readKey(config, 'transactionTimeoutSeconds');
  assert(
    !('transactionTimeoutSeconds' in config) ||
      (Number.isInteger(timeout) &&
        Number(timeout) >= 0 &&
        Number(timeout) <= MAX_TRANSACTION_TIMEOUT_SECONDS),
    `transactionTimeoutSeconds must be an integer from 0 to ${MAX_TRANSACTION_TIMEOUT_SECONDS}`,
  );
  if (!isGiven(readKey(config, 'transactional'))) {
    assert(
      !('transactionTimeoutSeconds' in config),
      'transactionTimeoutSeconds requires transactional',
    );
    return;
  }
  assert(
    !isGiven(readKey(config, 'perJobResults')),
    'transactional cannot be combined with perJobResults',
  );
}

// attorney.js:88-90
export function assertObjectName(value: unknown, name: string): void {
  assert(
    /^[\w.\-/]+$/.test(String(value)),
    `${name} can only contain alphanumeric characters, underscores, hyphens, periods, or forward slashes`,
  );
}

// manager.js:2184-2193: ids, or jobs as fetch() and work() hand them out,
// whose retryCount fences the call to the attempt that was fetched.
export function mapAttemptArg(
  id: string | string[] | JobAttempt | JobAttempt[],
  funcName: string,
): { ids: string[]; attempts?: number[] } {
  assert(isGiven(id), `${funcName}() requires an id`);
  const items: unknown[] = Array.isArray(id) ? id : [id];
  assert(items.length, `${funcName}() requires an id`);
  if (items.every((item) => typeof item === 'string')) {
    return { ids: items };
  }
  const jobs = items.filter(
    (item): item is JobAttempt =>
      typeof item === 'object' &&
      item !== null &&
      'id' in item &&
      typeof item.id === 'string' &&
      'retryCount' in item &&
      Number.isInteger(item.retryCount) &&
      Number(item.retryCount) >= 0,
  );
  assert(
    jobs.length === items.length,
    `${funcName}() requires either ids or jobs with an id and an integer retryCount, not a mix`,
  );
  return {
    ids: jobs.map((job) => job.id),
    attempts: jobs.map((job) => job.retryCount),
  };
}

// attorney.js:610-615
export function assertKey(key: unknown): void {
  if (!isGiven(key)) {
    return;
  }
  assert(typeof key === 'string', 'Key must be a string');
  assertObjectName(key, 'Key');
}

// attorney.js:605-609
// attorney.js:578-585 (12.38.0): the limit of a public list read, an
// integer from 1 to 100000, 1000 when left out.
export function assertListLimit(method: string, limit: unknown = 1000): number {
  assert(
    Number.isInteger(limit) &&
      typeof limit === 'number' &&
      limit >= 1 &&
      limit <= 100_000,
    `${method}: limit must be an integer between 1 and 100000`,
  );
  return limit;
}

// attorney.js:586-597: the `after` of a list read that pages by one value;
// with `id`, a uuid in any spelling the uuid type accepts.
export function assertListAfter(
  method: string,
  after: unknown,
  id = false,
): void {
  assert(
    after === undefined || (typeof after === 'string' && after.length > 0),
    `${method}: after must be a non-empty string`,
  );
  assert(
    !id ||
      after === undefined ||
      (typeof after === 'string' && Uuid.accepts(after)),
    `${method}: after must be a uuid`,
  );
}

export function assertQueueName(name: unknown): asserts name is string {
  assert(isGiven(name), 'Name is required');
  assert(typeof name === 'string', 'Name must be a string');
  assertObjectName(name, 'Name');
}

// attorney.js:91-102
export function validateQueueArgs(config: object): void {
  const deadLetter = 'deadLetter' in config ? config.deadLetter : undefined;
  assert(
    !('deadLetter' in config) ||
      deadLetter === null ||
      typeof deadLetter === 'string',
    'deadLetter must be a string',
  );
  assert(
    !('notify' in config) || typeof config.notify === 'boolean',
    'notify must be a boolean',
  );
  if (isGiven(deadLetter)) {
    assertObjectName(deadLetter, 'deadLetter');
  }
  validateRetryConfig(config);
  validateExpirationConfig(config);
  validateRetentionConfig(config);
  validateDeletionConfig(config);
  validateHeartbeatConfig(config);
}

// attorney.js:119-154: the positional send(name, data, options) and the
// request send({ name, data, options }), the options checked and returned
// as an own-property copy. The startAfter normalization it ends with lives
// in StartAfter.
export function checkSendArgs(args: readonly unknown[]): {
  name: unknown;
  data: unknown;
  options: SendOptions;
} {
  let name: unknown;
  let data: unknown;
  let options: unknown;
  const [first] = args;
  if (typeof first === 'string') {
    name = first;
    data = args[1];
    assert(
      typeof data !== 'function',
      'send() cannot accept a function as the payload.  Did you intend to use work()?',
    );
    options = args[2];
  } else if (typeof first === 'object') {
    assert(args.length === 1, 'send object API only accepts 1 argument');
    assert(first, 'boss requires all jobs to have a name');
    name = readKey(first, 'name');
    data = readKey(first, 'data');
    options = readKey(first, 'options');
  }
  const supplied = isGiven(options) ? options : {};
  assert(isGiven(name), 'boss requires all jobs to have a queue name');
  assert(typeof supplied === 'object', 'options should be an object');
  const copy: SendOptions = { ...supplied };
  assert(
    !('priority' in copy) || Number.isInteger(copy.priority),
    'priority must be an integer',
  );
  validateRetryConfig(copy);
  validateExpirationConfig(copy);
  validateRetentionConfig(copy);
  validateDeletionConfig(copy);
  validateGroupConfig(copy);
  validateHeartbeatConfig(copy);
  return { name, data, options: copy };
}

// attorney.js:209-216
function validateGroupConfig(config: object): void {
  if (
    !('group' in config) ||
    config.group === undefined ||
    config.group === null
  ) {
    return;
  }
  const group = config.group;
  assert(typeof group === 'object', 'group must be an object');
  assert(
    'id' in group && typeof group.id === 'string' && group.id.length > 0,
    'group.id must be a non-empty string',
  );
  assert(
    !('tier' in group) ||
      (typeof group.tier === 'string' && group.tier.length > 0),
    'group.tier must be a non-empty string if provided',
  );
}

// attorney.js:624-630
function validateRetryConfig(config: object): void {
  assert(
    !('retryDelay' in config) ||
      (Number.isInteger(config.retryDelay) && Number(config.retryDelay) >= 0),
    'retryDelay must be an integer >= 0',
  );
  assert(
    !('retryLimit' in config) ||
      (Number.isInteger(config.retryLimit) && Number(config.retryLimit) >= 0),
    'retryLimit must be an integer >= 0',
  );
  assert(
    !('retryBackoff' in config) ||
      config.retryBackoff === true ||
      config.retryBackoff === false,
    'retryBackoff must be either true or false',
  );
  const retryBackoff =
    'retryBackoff' in config ? config.retryBackoff : undefined;
  assert(
    !('retryDelayMax' in config) ||
      config.retryDelayMax === null ||
      retryBackoff === true,
    'retryDelayMax can only be set if retryBackoff is true',
  );
  assert(
    !('retryDelayMax' in config) ||
      config.retryDelayMax === null ||
      (Number.isInteger(config.retryDelayMax) &&
        Number(config.retryDelayMax) >= 0),
    'retryDelayMax must be an integer >= 0',
  );
}

// attorney.js:619-623
function validateExpirationConfig(config: object): void {
  const expireInSeconds =
    'expireInSeconds' in config ? config.expireInSeconds : undefined;
  assert(
    !('expireInSeconds' in config) || Number(expireInSeconds) >= 1,
    'configuration assert: expireInSeconds must be at least every second',
  );
  assert(
    !isGiven(expireInSeconds) ||
      Number(expireInSeconds) / 86400 <= MAX_JOB_EXPIRATION_DAYS,
    `configuration assert: expiration cannot exceed ${MAX_JOB_EXPIRATION_DAYS} days`,
  );
}

// attorney.js:616-618
function validateRetentionConfig(config: object): void {
  assert(
    !('retentionSeconds' in config) || Number(config.retentionSeconds) >= 1,
    'configuration assert: retentionSeconds must be at least every second',
  );
}

// attorney.js:704-706
function validateDeletionConfig(config: object): void {
  assert(
    !('deleteAfterSeconds' in config) || Number(config.deleteAfterSeconds) >= 0,
    'configuration assert: deleteAfterSeconds must be at least 0 (0 disables deletion)',
  );
}

// attorney.js:631-633
function validateHeartbeatConfig(config: object): void {
  assert(
    !('heartbeatSeconds' in config) ||
      config.heartbeatSeconds === null ||
      (Number.isInteger(config.heartbeatSeconds) &&
        Number(config.heartbeatSeconds) >= 10),
    'heartbeatSeconds must be an integer >= 10',
  );
}
