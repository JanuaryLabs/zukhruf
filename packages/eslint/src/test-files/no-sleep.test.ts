import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-sleep.ts';

const timers = (specifiers: string, code: string) =>
  `import ${specifiers} from 'node:timers/promises';\n${code}`;
const delay = (code: string) =>
  `import { delay } from '@zukhruf/async';\n${code}`;

test('no-sleep reports a wait of a fixed time on the real clock', () => {
  typescriptRuleTester().run('no-sleep', rule, {
    valid: [
      // A name that is no timer of Node.
      `await sleep(50);`,
      `import { sleep } from './story.ts';\nawait sleep(50);`,
      timers(
        '{ setTimeout }',
        `async (setTimeout) => { await setTimeout(50); };`,
      ),
      // One turn of the event loop is no fixed time.
      timers('{ setImmediate }', `await setImmediate();`),
      timers('* as timers', `await timers.setImmediate();`),
      timers('{ scheduler }', `await scheduler.yield();`),
      `await new Promise((resolve) => setImmediate(resolve));`,
      // A timer of a clock that the test steps.
      `await new Promise((resolve) => clock.setTimeout(resolve, 100));`,
      delay(`await delay(50, { clock, signal: t.signal });`),
      delay(
        `await delay(50, { clock: new TestClock(t, 0), signal: undefined });`,
      ),
      `async (globalThis) => { await new Promise((resolve) => globalThis.setTimeout(resolve, 100)); };`,
      `async (setTimeout) => { await new Promise((resolve) => setTimeout(resolve, 100)); };`,
      delay(`(globalThis) => delay(50, { clock: globalThis, signal });`),
      // A delay of another package, whose options mean something else.
      `import { delay } from 'other';\nawait delay(50, { clock: globalThis });`,
      // The program of a child process, in a string.
      "await run(`import { setTimeout } from 'node:timers/promises';\\nawait setTimeout(50);`);",
      // A timer that no promise waits for.
      `const timer = setTimeout(() => child.kill(), 5000);`,
      `setTimeout(() => controller.abort(), 50);`,
      // The timer is a limit: something else settles the promise first.
      `await new Promise((resolve, reject) => { const timer = setTimeout(() => { child.kill(); reject(new Error('hung')); }, 5000); child.once('exit', () => { clearTimeout(timer); resolve(); }); });`,
      `await new Promise((resolve) => { const timer = setTimeout(resolve, 5000); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }); });`,
      `await new Promise((resolve) => emitter.once('ready', resolve));`,
      `await new Promise(() => {});`,
      `await new Job((resolve) => setTimeout(resolve, 50));`,
      // tests/no-sleep-poll-loop reports the loop.
      timers('{ setTimeout }', `while (!ready()) await setTimeout(10);`),
      timers(
        '{ setTimeout as sleep }',
        `for (let i = 0; i < 9; i++) { if (ready()) break; await sleep(10); }`,
      ),
      `while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));`,
      delay(`while (!ready()) await delay(10, { clock: globalThis, signal });`),
    ],
    invalid: [
      // setTimeout of node:timers/promises, under any name.
      timers('{ setTimeout }', `await setTimeout(50);`),
      timers('{ setTimeout as sleep }', `await sleep(50);`),
      timers('{ setTimeout as pause }', `await pause(settle * 2);`),
      timers('* as timers', `await timers.setTimeout(50);`),
      timers('timers', `await timers.setTimeout(50);`),
      `import { setTimeout as sleep } from 'timers/promises';\nawait sleep(50);`,
      timers(
        '{ setTimeout as sleep }',
        `await sleep(50, undefined, { signal: t.signal });`,
      ),
      timers('{ setTimeout as sleep }', `await sleep(0);`),
      // scheduler.wait of the same module.
      timers('{ scheduler }', `await scheduler.wait(50);`),
      timers('{ scheduler as host }', `await host.wait(50);`),
      timers('* as timers', `await timers.scheduler.wait(50);`),
      // The sleep of a fake or a helper, which another line awaits.
      timers('{ setTimeout as sleep }', `const settle = () => sleep(100);`),
      timers(
        '{ setTimeout as sleep }',
        `function settle() { return sleep(100); }`,
      ),
      timers(
        '{ setTimeout as sleep }',
        `void sleep(50).then(() => response.end());`,
      ),
      timers(
        '{ setTimeout as sleep }',
        `await Promise.all([work, sleep(50).then(() => stop.abort())]);`,
      ),
      // A new Promise that only a timer settles.
      `await new Promise((resolve) => setTimeout(resolve, 50));`,
      `await new Promise<void>((resolve) => { setTimeout(resolve, 50); });`,
      `await new Promise((resolve) => setTimeout(() => resolve('late'), 50));`,
      `await new Promise((resolve) => setTimeout(() => { resolve(); }, 50));`,
      `await new Promise(function (resolve) { setTimeout(resolve, 50); });`,
      `await new Promise((resolve) => { const timer = setTimeout(resolve, 50); timer.unref(); });`,
      `await new Promise((resolve) => globalThis.setTimeout(resolve, 50));`,
      `import { setTimeout as later } from 'node:timers';\nawait new Promise((resolve) => later(resolve, 50));`,
      `import * as timers from 'node:timers';\nawait new Promise((resolve) => timers.setTimeout(resolve, 50));`,
      `import timers = require('node:timers');\nawait new Promise((resolve) => timers.setTimeout(resolve, 50));`,
      `const answer = () => new Promise((_, reject) => setTimeout(() => reject(failure), 10));`,
      `const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));`,
      // delay of @zukhruf/async on the real clock.
      delay(`await delay(50, { clock: globalThis, signal: t.signal });`),
      `import { delay as pause } from '@zukhruf/async';\nawait pause(50, { clock: globalThis, signal: undefined });`,
      `import { delay } from './delay.ts';\nawait delay(50, { clock: globalThis, signal: undefined });`,
      // A loop that is no poll, and a loop whose timer no-sleep-poll-loop does not know by its name.
      timers(
        '{ setTimeout as sleep }',
        `for (const step of steps) { run(step); await sleep(50); }`,
      ),
      timers('{ setTimeout as pause }', `while (!ready()) await pause(10);`),
      // The timer of a race, in place or from a variable.
      timers(
        '{ setTimeout as sleep }',
        `assert.equal(await Promise.race([work, sleep(50, 'pending')]), 'pending');`,
      ),
      timers(
        '{ setTimeout as sleep }',
        `await Promise.race([work, sleep(50).then(() => 'quiet').catch(() => 'quiet')]);`,
      ),
      timers(
        '{ setTimeout as sleep }',
        `const timer = sleep(50, 'pending');\nawait Promise.race([work, timer]);`,
      ),
      `await Promise.race([work, new Promise((resolve) => setTimeout(() => resolve(false), 300))]);`,
      // Not a race: every promise is awaited.
      timers(
        '{ setTimeout as sleep }',
        `await Promise.all([work, sleep(50)]);`,
      ),
    ].map((code) => ({ code, errors: [{ messageId: 'matched' }] })),
  });
});
