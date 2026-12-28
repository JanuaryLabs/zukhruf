import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-process-env-alias.ts';
import wrapperRule from './no-single-env-read-wrapper.ts';

const ruleTester = typescriptRuleTester();

const envAlias = { messageId: 'envAlias' };

test('no-process-env-alias', () => {
  ruleTester.run('no-process-env-alias', rule, {
    valid: [
      // The narrowing of process.env.X does not reach into a closure.
      {
        code: `const dsn = process.env.DSN; if (dsn) { on(() => send(dsn)); }`,
      },
      { code: `const host = process.env.HOST; function f() { return host; }` },
      { code: `const host = process.env.HOST; class A { host = host; }` },
      // The constant saves the value that the file writes over.
      {
        code: `const saved = process.env.X; process.env.X = 'a'; run(); process.env.X = saved;`,
      },
      {
        code: `const saved = process.env.X; delete process.env['X']; f(saved);`,
      },
      { code: `const saved = process.env.X; process.env.X ??= 'a'; f(saved);` },
      {
        code: `const saved = process.env.X; Object.assign(process.env, next); f(saved);`,
      },
      { code: `const saved = process.env.X; process.env = next; f(saved);` },
      {
        code: `const saved = process.env.X; process.env[key] = 'a'; f(saved);`,
      },
      // A constant holds a check of it: process.env.X is not narrowed by that.
      {
        code: `const token = process.env.TOKEN; const signedIn = token !== undefined; if (signedIn) f(token);`,
      },
      // A value of its own.
      { code: `const host = process.env.HOST ?? 'localhost'; f(host);` },
      { code: `const url = new URL(process.env.URL); f(url);` },
      { code: `const hosts = process.env.HOSTS.split(','); f(hosts);` },
      { code: `const { HOST } = process.env; f(HOST);` },
      { code: `const { HOST: host } = process.env; f(host);` },
      { code: `const value = process.env[key]; f(value);` },
      { code: `const env = process.env; f(env);` },
      { code: `let host = process.env.HOST; f(host);` },
      { code: `var host = process.env.HOST; f(host);` },
      // A conversion that several places share.
      { code: `const port = Number(process.env.PORT); f(port); g(port);` },
      { code: `export const port = Number(process.env.PORT);` },
      { code: `const port = Number(process.env.PORT); export { port };` },
      { code: `const port = Number(process.env.PORT ?? 80); f(port);` },
      // Names of the file, not of the runtime.
      {
        code: `function f(process) { const host = process.env.HOST; g(host); }`,
      },
      {
        code: `import process = Runtime.process; const host = process.env.HOST; f(host);`,
      },
      {
        code: `import { Number } from './number.ts'; const port = Number(process.env.PORT); f(port);`,
      },
    ],
    invalid: [
      {
        code: `const host = process.env.HOST;\nserve({ hostname: host });\n`,
        output: `serve({ hostname: process.env.HOST });\n`,
        errors: [
          {
            message:
              'Do not give process.env.HOST a second name. Read it where `host` is used: the startup schema already validates it.',
          },
        ],
      },
      {
        code: `const host = process.env['HOST'];\nif (!host) throw new Error('no host');\nserve(host);`,
        output: `if (!process.env['HOST']) throw new Error('no host');\nserve(process.env['HOST']);`,
        errors: [envAlias],
      },
      {
        code: `import process from 'node:process';\nconst host = process.env.HOST;\nserve(host);`,
        output: `import process from 'node:process';\nserve(process.env.HOST);`,
        errors: [envAlias],
      },
      {
        code: `import process = require('node:process');\nconst host = process.env.HOST;\nserve(host);`,
        output: `import process = require('node:process');\nserve(process.env.HOST);`,
        errors: [envAlias],
      },
      // A write of another variable.
      {
        code: `process.env.TZ = 'UTC';\nconst host = process.env.HOST;\nserve(host);`,
        output: `process.env.TZ = 'UTC';\nserve(process.env.HOST);`,
        errors: [envAlias],
      },
      {
        code: `const token = process.env.TOKEN;\nconnect({ token });`,
        output: `connect({ token: process.env.TOKEN });`,
        errors: [envAlias],
      },
      {
        code: `function f() {\n  const token = process.env.TOKEN;\n  return token;\n}`,
        output: `function f() {\n  return process.env.TOKEN;\n}`,
        errors: [envAlias],
      },
      {
        code: `f(); const token = process.env.TOKEN; g(token);`,
        output: `f(); g(process.env.TOKEN);`,
        errors: [envAlias],
      },
      {
        code: `f(); const token = process.env.TOKEN;\ng(token);`,
        output: `f();\ng(process.env.TOKEN);`,
        errors: [envAlias],
      },
      // Parentheses only where the text needs them.
      {
        code: `const token = process.env.TOKEN!;\nf(token.length, token);`,
        output: `f(process.env.TOKEN!.length, process.env.TOKEN!);`,
        errors: [envAlias],
      },
      {
        code: `const mode = process.env.MODE as Mode;\nf(mode);`,
        output: `f(process.env.MODE as Mode);`,
        errors: [envAlias],
      },
      {
        code: `const mode = process.env.MODE as Mode;\nf(mode.length);`,
        output: `f((process.env.MODE as Mode).length);`,
        errors: [envAlias],
      },
      {
        code: `const mode = process.env.MODE satisfies Mode;\nif (mode === 'a') f();`,
        output: `if ((process.env.MODE satisfies Mode) === 'a') f();`,
        errors: [envAlias],
      },
      {
        code: `const mode = process.env.MODE as Mode;\nconst same = (mode) === 'a';`,
        output: `const same = (process.env.MODE as Mode) === 'a';`,
        errors: [envAlias],
      },
      {
        code: `const host = process?.env.HOST;\nf(host.length);`,
        output: `f((process?.env.HOST).length);`,
        errors: [envAlias],
      },
      // A conversion that one place reads.
      {
        code: `const port = Number.parseInt(process.env.PORT, 10);\nserve({ port });`,
        output: `serve({ port: Number.parseInt(process.env.PORT, 10) });`,
        errors: [envAlias],
      },
      {
        code: `const port = Number(process.env.PORT);\nserve(port);`,
        output: `serve(Number(process.env.PORT));`,
        errors: [envAlias],
      },
      {
        code: `const port = parseInt(process.env.PORT!, 10);\nserve(port);`,
        output: `serve(parseInt(process.env.PORT!, 10));`,
        errors: [envAlias],
      },
      // Aliases whose edits interleave: one fix holds both.
      {
        code: `const port = Number(process.env.PORT);\nconst host = process.env.HOST;\nserve({ port, host });`,
        output: `serve({ port: Number(process.env.PORT), host: process.env.HOST });`,
        errors: [envAlias, envAlias],
      },
      {
        code: `function a() {\n  const x = process.env.X;\n  f(x);\n}\nfunction b() {\n  const y = process.env.Y;\n  f(y);\n}`,
        output: `function a() {\n  f(process.env.X);\n}\nfunction b() {\n  f(process.env.Y);\n}`,
        errors: [envAlias, envAlias],
      },
      // Reported with no fix.
      ...[
        `export const host = process.env.HOST;`,
        `const host = process.env.HOST; export { host };`,
        `const host = process.env.HOST; export default host;`,
        `const host: string = process.env.HOST; f(host);`,
        `const host = process.env.HOST, other = 1; f(host, other);`,
        `const host = process.env.HOST; type Host = typeof host;`,
        `// The address that the proxy sees.\nconst host = process.env.HOST;\nf(host);`,
        `const host = process.env.HOST; // set by the proxy\nf(host);`,
        `const host = /* set by the proxy */ process.env.HOST;\nf(host);`,
        // A check of one read of a cast does not narrow the next.
        `const mode = process.env.MODE as Mode; if (mode) f(mode);`,
        // The read would mean another process.
        `const host = process.env.HOST; { const process = 1; f(host, process); }`,
        // The two statements would become one.
        `f()\nconst host = process.env.HOST;\n[1].map(String); f(host);`,
      ].map((code) => ({ code, output: null, errors: [envAlias] })),
    ],
  });
});

test('no-process-env-alias and no-single-env-read-wrapper report different code', () => {
  const linter = new Linter();
  const lines = [
    `const host = process.env.HOST; f(host);`,
    `const getHost = () => process.env.HOST;`,
    `function readHost() { return process.env.HOST; }`,
    `function useHost() { const own = process.env.HOST; return own; }`,
  ];

  const messages = linter.verify(lines.join('\n'), {
    languageOptions: { parser: tseslint.parser },
    plugins: { env: { rules: { alias: rule, wrapper: wrapperRule } } },
    rules: { 'env/alias': 'error', 'env/wrapper': 'error' },
  });

  assert.deepEqual(
    messages.map(({ line, ruleId }) => [line, ruleId]),
    [
      [1, 'env/alias'],
      [2, 'env/wrapper'],
      [3, 'env/wrapper'],
      [4, 'env/alias'],
    ],
  );
});
