import { test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-monkey-patch.ts';

test('no-monkey-patch reports a replacement of a member of a module, a global or a prototype', () => {
  typescriptRuleTester().run('no-monkey-patch', rule, {
    valid: [
      // An object of the test's own.
      { code: `const api = { fetch() {} };\napi.fetch = () => 1;` },
      {
        code: `import { test } from 'node:test';\ntest('x', (t) => { const api = { fetch() {} }; t.mock.method(api, 'fetch'); });`,
      },
      {
        code: `class Clock { now() { return 1; } }\nconst clock = new Clock();\nclock.now = () => 2;`,
      },
      { code: `const options = Object.assign({}, defaults, { retries: 1 });` },
      {
        code: `const state = {};\nObject.defineProperty(state, 'x', { value: 1 });`,
      },
      // The prototype of a class the test declares.
      {
        code: `class OtherVersion extends Error {}\nObject.defineProperty(OtherVersion.prototype, Symbol.for('x'), { value: true });`,
      },
      {
        code: `class Disposed extends Error {}\nReflect.deleteProperty(Disposed.prototype, 'x');`,
      },
      // An instance made from an imported class is the test's own.
      {
        code: `import { Queue } from './queue.ts';\nconst queue = new Queue();\nqueue.rename = async () => {};`,
      },
      // A reader and a call, not a replacement.
      { code: `import fs from 'node:fs';\nconst read = fs.readFileSync;` },
      { code: `console.log('x');` },
      // Code inside a string is the source of a child process.
      {
        code: `spawn(process.execPath, ['--eval', "require('node:fs').rename = () => {}; console.log = () => {};"]);`,
      },
      {
        code: 'const source = `import fs from "node:fs";\\nfs.rename = () => {};\\nDate.now = () => 0;`;\nexecFileSync(process.execPath, ["--input-type=module", "--eval", source]);',
      },
      // process.env is no-process-env-write's.
      { code: `process.env.DEBUG = '1';` },
      { code: `Object.assign(process.env, { DEBUG: '1' });` },
      // The exports of a CommonJS module.
      { code: `module.exports = { run };\nexports.run = run;` },
    ],
    invalid: [
      // (a) a member of an imported module or namespace.
      `import fsPromises from 'node:fs/promises';\nfsPromises.rename = async () => {};`,
      `import * as fs from 'node:fs';\nfs.statfsSync = () => ({});`,
      `import { promises } from 'node:fs';\npromises.rename = async () => {};`,
      `import fs from 'node:fs';\n(fs as any).rename = () => {};`,
      `import fs from 'node:fs';\nfs['rename'] = () => {};`,
      `import fs from 'node:fs';\ndelete fs.rename;`,
      `const fs = require('node:fs');\nfs.rename = () => {};`,
      `const { promises } = require('node:fs');\npromises.rename = async () => {};`,
      `const fs = await import('node:fs');\nfs.rename = () => {};`,
      `import { logger } from './logger.ts';\ntest('x', () => { logger.level = 'silent'; });`,
      // (b) Object.assign onto a module, a prototype or a global.
      `import fs from 'node:fs';\nObject.assign(fs, { rename() {} });`,
      `import { Queue } from './queue.ts';\nObject.assign(Queue.prototype, { rename() {} });`,
      `Object.assign(globalThis, { fetch: fake });`,
      // (c) a prototype, defineProperty, and the globals.
      `import { Queue } from './queue.ts';\nQueue.prototype.rename = async () => {};`,
      `Object.getPrototypeOf(db).close = () => {};`,
      `Object.defineProperty(Node.prototype, 'removeChild', { value: remove });`,
      `test('x', () => { Error.stackTraceLimit = Infinity; });`,
      `import fs from 'node:fs';\nObject.defineProperty(fs, 'rename', { value: () => {} });`,
      `test('x', () => { Object.defineProperty(process.versions, 'node', { value: '20.0.0' }); });`,
      `test('x', () => { Object.defineProperty(process, 'platform', { value: 'win32' }); });`,
      `test('x', () => { process.versions.bun = '1.0.0'; });`,
      `console.log = () => {};`,
      `Date.now = () => 0;`,
      `globalThis.fetch = fake;`,
      `Reflect.set(globalThis, 'fetch', fake);`,
      // (d) a mock that replaces a member of a shared object.
      `import { test } from 'node:test';\ntest('x', (t) => { t.mock.method(console, 'log'); });`,
      `import fs from 'node:fs';\nimport { test } from 'node:test';\ntest('x', (t) => { t.mock.method(fs, 'statfsSync'); });`,
      `import { test } from 'node:test';\ntest('x', (t) => { t.mock.property(process, 'platform', 'win32'); });`,
      `import { test } from 'node:test';\ntest('x', (t) => { t.mock.getter(process, 'pid'); });`,
      `import { test } from 'node:test';\ntest('x', (t) => { t.mock.setter(process, 'exitCode'); });`,
      `import { mock } from 'node:test';\nmock.method(Date, 'now');`,
      `import { Queue } from './queue.ts';\nimport { test } from 'node:test';\ntest('x', (t) => { t.mock.method(Queue.prototype, 'rename'); });`,
      `vi.spyOn(console, 'error');`,
      `import fs from 'node:fs';\njest.spyOn(fs, 'readFileSync');`,
    ].map((code) => ({ code, errors: [{ messageId: 'matched' }] })),
  });
});

test('no-monkey-patch allows a fake that dispatches through the scope of its test, and no other', () => {
  typescriptRuleTester().run('no-monkey-patch', rule, {
    valid: [
      `import fsPromises from 'node:fs/promises';\nconst real = fsPromises.rename;\nconst renames = new AsyncLocalStorage();\nfsPromises.rename = (...args) => (renames.getStore() ?? real)(...args);`,
      `import fsPromises from 'node:fs/promises';\nconst mounts = new AsyncLocalStorage();\nObject.assign(fsPromises, { statfs: (...args) => (mounts.getStore() ?? real)(...args) });`,
      `import { getTestContext } from 'node:test';\nconst realNow = Date.now;\nDate.now = () => clocks.get(getTestContext()) ?? realNow();`,
      `import { DuckDBInstance } from '@duckdb/node-api';\nObject.assign(DuckDBInstance.prototype, {\n  connect() { return (natives.getStore()?.connect ?? real.connect).call(this); },\n  closeSync() { const native = natives.getStore(); real.close.call(this); },\n});`,
      // A helper of the file returns the function that reads the scope.
      `import { logger } from '@nx/devkit';\nfunction dispatcher(level) { return (...args) => { const logs = scopes.getStore(); if (logs) logs[level].push(args); else real[level](...args); }; }\nObject.assign(logger, { warn: dispatcher('warn'), error: dispatcher('error') });`,
      `import fsPromises from 'node:fs/promises';\nObject.assign(fsPromises, Object.fromEntries(names.map((name) => [name, (...args) => (fakes.getStore()?.[name] ?? real[name])(...args)])));`,
      `const removeChild = Node.prototype.removeChild;\nObject.defineProperty(Node.prototype, 'removeChild', { configurable: true, value(child) { return (blurs.getStore() ?? removeChild).call(this, child); } });`,
    ].map((code) => ({ code })),
    invalid: [
      // One member of the object does not read the scope.
      `import fsPromises from 'node:fs/promises';\nObject.assign(fsPromises, { statfs: (...args) => (mounts.getStore() ?? real)(...args), rename: fake });`,
      // The function reads the scope nowhere.
      `import fsPromises from 'node:fs/promises';\nconst renames = new AsyncLocalStorage();\nfsPromises.rename = (...args) => real(...args);`,
      // node:test's mock is installed for the whole process, whatever it calls.
      `import { test } from 'node:test';\ntest('x', (t) => { t.mock.method(console, 'log', () => scopes.getStore()); });`,
      `const remove = (child) => child;\nObject.defineProperty(Node.prototype, 'removeChild', { value: remove });`,
    ].map((code) => ({ code, errors: [{ messageId: 'matched' }] })),
  });
});

test('no-monkey-patch allows a setting that is no function, set once at the top level of the module and never written again', () => {
  typescriptRuleTester().run('no-monkey-patch', rule, {
    valid: [
      `Error.stackTraceLimit = Infinity;\ntest('x', () => {});`,
      `Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);`,
      `Object.defineProperty(process, 'platform', { value: 'win32' });`,
      // A constant template and a number each name one member.
      'Error[`stackTraceLimit`] = Infinity;',
      `globalThis[0] = 1;`,
      // A read of the setting is no write.
      `Error.stackTraceLimit = Infinity;\nconst limit = Error.stackTraceLimit;`,
    ].map((code) => ({ code })),
    invalid: [
      // Inside a test, a function or a hook: it changes while the others run.
      `test('x', () => { Error.stackTraceLimit = Infinity; });`,
      `export function setUp() { Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true); }`,
      // A function is a fake, not a setting.
      `Date.now = () => 0;`,
      `Reflect.set(globalThis, 'fetch', fake);`,
    ].map((code) => ({ code, errors: [{ messageId: 'matched' }] })),
  });
  typescriptRuleTester().run('no-monkey-patch', rule, {
    valid: [],
    invalid: [
      // The file writes the setting again: both writes are reported.
      {
        code: `Error.stackTraceLimit = Infinity;\ntest('x', () => { Error.stackTraceLimit = 10; });`,
        errors: 2,
      },
      {
        code: `Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);\ntest('x', () => { Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT'); });`,
        errors: 2,
      },
      {
        code: `Error.stackTraceLimit = Infinity;\nError.stackTraceLimit = 10;`,
        errors: 2,
      },
    ],
  });
});

test('no-monkey-patch allows an assignment to process.exitCode anywhere, and no other change of process', () => {
  typescriptRuleTester().run('no-monkey-patch', rule, {
    valid: [
      `process.exitCode = 0;`,
      `test('x', () => { process.exitCode = 0; });`,
      `before(() => { process.exitCode = 0; });`,
      `const { code, signal } = await ended.promise;\nif (signal === null) process.exitCode = code ?? 1;`,
      `process['exitCode'] = 1;\nprocess.exitCode = 0;`,
      "test('x', () => { process[`exitCode`] = 0; });",
    ].map((code) => ({ code })),
    invalid: [
      `test('x', () => { Object.defineProperty(process, 'platform', { value: 'win32' }); });`,
      `test('x', () => { process.platform = 'win32'; });`,
      `test('x', () => { Object.defineProperty(process, 'exitCode', { value: 1 }); });`,
      `test('x', () => { delete process.exitCode; });`,
      `import { test } from 'node:test';\ntest('x', (t) => { t.mock.setter(process, 'exitCode'); });`,
    ].map((code) => ({ code, errors: [{ messageId: 'matched' }] })),
  });
});

test('no-monkey-patch reports a call that changes the current folder or the umask of the process, and no read of one', () => {
  typescriptRuleTester().run('no-monkey-patch', rule, {
    valid: [
      // Without an argument, umask only reads.
      `const umask = process.umask();`,
      `const folder = process.cwd();`,
      // A reference is no call.
      `const { chdir } = process;`,
      // Code inside a string is the source of a child process.
      `spawn(process.execPath, ['--eval', "process.chdir('/tmp'); process.umask(0o077);"]);`,
      'const source = `process.chdir(${JSON.stringify(scratch.path)});`;\nexecFileSync(process.execPath, ["--input-type=module", "--eval", source]);',
      // A name of the file's own, and the same name on another object.
      `function chdir(folder) { return folder; }\nchdir('/tmp');`,
      `import { chdir } from './shell.ts';\nchdir('/tmp');`,
      `test('x', () => { const process = { chdir() {}, umask() {} }; process.chdir('/tmp'); process.umask(0o077); });`,
      `import process from './process.ts';\nprocess.chdir('/tmp');`,
      `const globalThis = { process: { chdir() {} } };\nglobalThis.process.chdir('/tmp');`,
      `shell.process.chdir('/tmp');\nshell.chdir('/tmp');`,
      // The environment is no-process-env-write's.
      `process.loadEnvFile('.env');`,
    ].map((code) => ({ code })),
    invalid: [
      ...[
        `test('x', () => { process.chdir('/tmp'); });`,
        `test('x', () => { process.umask(0o077); });`,
        // At the top level of the module too.
        `process.chdir(import.meta.dirname);`,
        `process['chdir']('/tmp');`,
        `process.chdir?.('/tmp');`,
        `(process as any).umask(0o077);`,
        `globalThis.process.chdir('/tmp');`,
        `globalThis.process.umask(0o077);`,
        `import process from 'node:process';\nprocess.chdir('/tmp');`,
        `import proc from 'process';\nproc.umask(0o077);`,
        `import * as proc from 'node:process';\nproc.chdir('/tmp');`,
        `import proc = require('node:process');\nproc.chdir('/tmp');`,
      ].map((code) => ({ code, errors: [{ messageId: 'processSetting' }] })),
      // The restore changes it once more for the tests beside it.
      {
        code: `test('x', () => { const umask = process.umask(0o077); try { run(); } finally { process.umask(umask); } });`,
        errors: 2,
      },
    ],
  });
});
