import { describe, test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-abort-only-signal-listener.ts';

const errors = [{ messageId: 'onlyAborts' }];

function reports(...codes: string[]): void {
  typescriptRuleTester().run('no-abort-only-signal-listener', rule, {
    valid: [],
    invalid: codes.map((code) => ({ code, output: null, errors })),
  });
}

function passes(...codes: string[]): void {
  typescriptRuleTester().run('no-abort-only-signal-listener', rule, {
    valid: codes,
    invalid: [],
  });
}

describe('no-abort-only-signal-listener', () => {
  test('a listener that only aborts is reported for each termination signal and each method that adds a listener', () => {
    reports(
      `process.on('SIGINT', () => controller.abort());`,
      `process.once('SIGTERM', () => controller.abort());`,
      `process.addListener('SIGHUP', () => controller.abort());`,
      `process.prependListener('SIGINT', () => controller.abort());`,
      `process.prependOnceListener('SIGINT', () => controller.abort());`,
    );
  });

  test('the listener is reported in each form that a function written in place has, with and without a reason', () => {
    reports(
      `process.once('SIGINT', () => { controller.abort(); });`,
      `process.once('SIGINT', function () { controller.abort(); });`,
      `process.once('SIGINT', function stop() { return controller.abort(); });`,
      `process.once('SIGINT', (signal) => controller.abort(new Error(signal)));`,
      `process.once('SIGINT', () => void controller?.abort('stopped'));`,
      `process.once('SIGINT', () => { reads.abort(); writes.abort(); });`,
      `class App { #work = new AbortController(); start() { process.once('SIGINT', () => this.#work.abort()); } }`,
    );
  });

  test('the listener is reported on an import of node:process', () => {
    reports(
      `import process from 'node:process';\nprocess.once('SIGINT', () => controller.abort());`,
      `import * as host from 'process';\nhost.once('SIGINT', () => controller.abort());`,
      `import host = require('node:process');\nhost.once('SIGINT', () => controller.abort());`,
    );
  });

  test('the listener is reported in a loop over signal names', () => {
    reports(
      `for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());`,
      `for (const signal of ['SIGINT', 'SIGTERM'] as const) {\n  process.on(signal, () => { controller.abort(new Error(signal)); });\n}`,
      `const SIGNALS = ['SIGINT', 'SIGTERM'] as const;\nfor (const signal of SIGNALS) process.once(signal, () => controller.abort());`,
      `['SIGINT', 'SIGTERM'].forEach((signal) => process.once(signal, () => controller.abort()));`,
      `const SIGNALS = ['SIGUSR2', 'SIGTERM'];\nSIGNALS.forEach(function (signal) { process.once(signal, () => controller.abort()); });`,
    );
  });

  test('a listener that does something other than abort passes', () => {
    passes(
      `process.on('SIGINT', () => child.kill('SIGINT'));`,
      `process.on('SIGINT', () => {});`,
      `process.once('SIGINT', () => stopped.resolve());`,
      `process.once('SIGINT', () => console.log('stopping'));`,
      `process.once('SIGINT', () => { process.exitCode = 130; });`,
      `process.once('SIGINT', () => process.exit(130));`,
    );
  });

  test('a listener that aborts and also does something else passes', () => {
    passes(
      `process.once('SIGINT', () => { controller.abort(); process.exitCode = 130; });`,
      `process.once('SIGINT', () => { console.log('stopping'); controller.abort(); });`,
      `process.once('SIGINT', (signal) => { controller.abort(); child.kill(signal); });`,
    );
  });

  test('a listener that is a name passes, because it can do anything', () => {
    passes(
      `const stop = () => controller.abort();\nprocess.once('SIGINT', stop);`,
      `process.once('SIGINT', app.stop);`,
      `for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, forward);`,
    );
  });

  test('another event, another emitter and a call that adds no listener pass', () => {
    passes(
      `process.once('SIGUSR2', () => controller.abort());`,
      `process.once('beforeExit', () => controller.abort());`,
      `for (const signal of ['SIGUSR1', 'SIGUSR2']) process.once(signal, () => controller.abort());`,
      `child.once('SIGINT', () => controller.abort());`,
      `function run(process) { process.once('SIGINT', () => controller.abort()); }`,
      `import { process } from './child.ts';\nprocess.once('SIGINT', () => controller.abort());`,
      `process.off('SIGINT', () => controller.abort());`,
    );
  });

  test('a signal name that the file does not fix passes', () => {
    passes(
      `function stopAt(signal) { process.once(signal, () => controller.abort()); }`,
      `import { SIGNALS } from './signals.ts';\nfor (const signal of SIGNALS) process.once(signal, () => controller.abort());`,
      `['SIGINT'].map((signal) => process.once(signal, () => controller.abort()));`,
      `['SIGINT'].forEach((name, index) => process.once(index, () => controller.abort()));`,
    );
  });
});
