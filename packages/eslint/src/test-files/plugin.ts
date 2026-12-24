import type { ESLint } from 'eslint';

import manifest from '../../package.json' with { type: 'json' };
import type { Namespace } from '../presets.ts';
import noAppCodeImport from './no-app-code-import.ts';
import noAssertInRetryUntilReady from './no-assert-in-retry-until-ready.ts';
import noBackingServiceImport from './no-backing-service-import.ts';
import noCatchAllMswHandler from './no-catch-all-msw-handler.ts';
import noCurrentDate from './no-current-date.ts';
import noDirectMswServer from './no-direct-msw-server.ts';
import noGlobalTestMock from './no-global-test-mock.ts';
import noMonkeyPatch from './no-monkey-patch.ts';
import noOwnModuleMock from './no-own-module-mock.ts';
import noOwnTestTimeout from './no-own-test-timeout.ts';
import noOwnWaitLimit from './no-own-wait-limit.ts';
import noProcessEnvWrite from './no-process-env-write.ts';
import noSerialTests from './no-serial-tests.ts';
import noSleepPollLoop from './no-sleep-poll-loop.ts';
import noSleep from './no-sleep.ts';
import noTabularTest from './no-tabular-test.ts';
import noTestLifecycleHooks from './no-test-lifecycle-hooks.ts';
import noTimerRace from './no-timer-race.ts';
import noWallClockBound from './no-wall-clock-bound.ts';
import oneTestRunner from './one-test-runner.ts';
import preferEach from './prefer-each.ts';

/**
 * The rules of test code: they read test files and `src/testing`, and no
 * shipped file (ADR 0028). The plugin has no configs: `zukhruf/tests`
 * registers it and turns its rules on.
 */
export default {
  meta: {
    name: manifest.name,
    version: manifest.version,
    namespace: 'tests' satisfies Namespace,
  },
  rules: {
    'no-test-lifecycle-hooks': noTestLifecycleHooks,
    'no-process-env-write': noProcessEnvWrite,
    'no-direct-msw-server': noDirectMswServer,
    'no-catch-all-msw-handler': noCatchAllMswHandler,
    'no-timer-race': noTimerRace,
    'no-sleep-poll-loop': noSleepPollLoop,
    'no-sleep': noSleep,
    'no-wall-clock-bound': noWallClockBound,
    'no-own-test-timeout': noOwnTestTimeout,
    'no-own-wait-limit': noOwnWaitLimit,
    'no-global-test-mock': noGlobalTestMock,
    'no-monkey-patch': noMonkeyPatch,
    'no-assert-in-retry-until-ready': noAssertInRetryUntilReady,
    'no-own-module-mock': noOwnModuleMock,
    'one-test-runner': oneTestRunner,
    'prefer-each': preferEach,
    'no-tabular-test': noTabularTest,
    'no-serial-tests': noSerialTests,
    'no-current-date': noCurrentDate,
    'no-app-code-import': noAppCodeImport,
    'no-backing-service-import': noBackingServiceImport,
  },
} satisfies ESLint.Plugin;
