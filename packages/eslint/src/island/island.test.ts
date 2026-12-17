import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import plugin from './plugin.ts';

const workspaceFiles = {
  'nx.json': '{}',
  'packages/island/project.json': JSON.stringify({ tags: ['layer:island'] }),
  'packages/island/src/index.ts': '',
  'packages/library/project.json': JSON.stringify({ tags: [] }),
  'packages/library/src/index.ts': '',
  'apps/host/project.json': JSON.stringify({ tags: ['scope:app'] }),
  'apps/host/src/main.ts': '',
};

test('island/no-console reports console in islands and in library globs, not in hosts', async () => {
  await using workspace = await fixtureWorkspace(workspaceFiles);
  const libraries = { island: { libraries: ['packages/library/**/*.ts'] } };

  typescriptRuleTester().run('no-console', plugin.rules['no-console'], {
    valid: [
      {
        code: `console.log('started');`,
        filename: workspace.path('apps/host/src/main.ts'),
        settings: libraries,
      },
      // A local binding named console is not the global.
      {
        code: `const console = logger(); console.log('x');`,
        filename: workspace.path('packages/island/src/index.ts'),
      },
    ],
    invalid: [
      {
        code: `console.log('x');`,
        filename: workspace.path('packages/island/src/index.ts'),
        errors: [{ messageId: 'console' }],
      },
      {
        code: `console.error('x');`,
        filename: workspace.path('packages/library/src/index.ts'),
        settings: libraries,
        errors: [{ messageId: 'console' }],
      },
    ],
  });
});

test('island/jsdom-virtual-console reports a JSDOM without its own virtual console in library code', async () => {
  await using workspace = await fixtureWorkspace(workspaceFiles);
  const island = workspace.path('packages/island/src/index.ts');
  const jsdom = `import { JSDOM, VirtualConsole } from 'jsdom';`;

  typescriptRuleTester().run(
    'jsdom-virtual-console',
    plugin.rules['jsdom-virtual-console'],
    {
      valid: [
        {
          code: `${jsdom} new JSDOM('<p>', { url: 'https://x.test', virtualConsole: new VirtualConsole() });`,
          filename: island,
        },
        {
          code: `class JSDOM { constructor(html: string) {} } new JSDOM('<p>');`,
          filename: island,
        },
        {
          code: `${jsdom} new JSDOM('<p>');`,
          filename: workspace.path('apps/host/src/main.ts'),
        },
      ],
      invalid: [
        {
          code: `${jsdom} new JSDOM('<p>');`,
          filename: island,
          errors: [{ messageId: 'virtualConsole' }],
        },
        {
          code: `${jsdom} new JSDOM('<p>', { url: 'https://x.test' });`,
          filename: island,
          errors: [{ messageId: 'virtualConsole' }],
        },
        {
          code: `${jsdom} const options = { virtualConsole: new VirtualConsole() }; new JSDOM('<p>', options);`,
          filename: island,
          errors: [{ messageId: 'virtualConsole' }],
        },
        {
          code: `import { JSDOM as Dom } from 'jsdom'; new Dom('<p>', {});`,
          filename: island,
          errors: [{ messageId: 'virtualConsole' }],
        },
      ],
    },
  );
});

test('island/no-process-env reports both read forms in islands only', async () => {
  await using workspace = await fixtureWorkspace(workspaceFiles);
  const island = workspace.path('packages/island/src/index.ts');

  typescriptRuleTester().run('no-process-env', plugin.rules['no-process-env'], {
    valid: [
      {
        code: `const port = process.env.PORT;`,
        filename: workspace.path('apps/host/src/main.ts'),
      },
      { code: `const cwd = process.cwd();`, filename: island },
    ],
    invalid: [
      {
        code: `const port = process.env.PORT;`,
        filename: island,
        errors: [{ messageId: 'matched' }],
      },
      {
        code: `const port = process['env'].PORT;`,
        filename: island,
        errors: [{ messageId: 'matched' }],
      },
      {
        code: `const { env } = process;`,
        filename: island,
        errors: [{ messageId: 'matched' }],
      },
    ],
  });
});

test('island/no-generic-port reports generic port methods in islands only', async () => {
  await using workspace = await fixtureWorkspace(workspaceFiles);
  const island = workspace.path('packages/island/src/index.ts');

  typescriptRuleTester().run(
    'no-generic-port',
    plugin.rules['no-generic-port'],
    {
      valid: [
        {
          code: `interface Store { get(key: string): Promise<unknown>; }`,
          filename: island,
        },
        {
          code: `interface Store { get<T>(key: string): Promise<T>; }`,
          filename: workspace.path('apps/host/src/main.ts'),
        },
        // Generic only in what it takes: the response is not generic.
        {
          code: `interface Each<Context> { <Row>(rows: readonly Row[], name: (row: Row) => string, body: (context: Context, row: Row) => void): Promise<void>; }`,
          filename: island,
        },
        {
          code: `interface Report { join<Row>(rows: readonly Row[], line: (row: Row) => string): string; }`,
          filename: island,
        },
        {
          code: `type Visit = <Row>(rows: readonly Row[], visit: (row: Row) => void) => Promise<void>;`,
          filename: island,
        },
        // The inner T is the returned function's own input, not the response.
        {
          code: `interface Curry { make<T>(x: T): <T>(y: T) => void; }`,
          filename: island,
        },
        // A variable's type is not a port.
        {
          code: `const read: <T>() => T = () => { throw new Error('unset'); };`,
          filename: island,
        },
      ],
      invalid: [
        `interface Store { get<T>(key: string): Promise<T>; }`,
        `type Fetch = <T>(url: string) => Promise<T>;`,
        `interface Call { <T>(url: string): Promise<T>; }`,
        `interface Reader { read<T>(): T; }`,
        `interface List { list<T>(): Promise<T[]>; }`,
        // Syntax cannot tell whether Schema<T> gives a T or only takes one.
        `interface Schema<T> { parse(input: unknown): T } interface Parser { read<T>(schema: Schema<T>): Promise<T>; }`,
        // The outer T reaches the response through the returned function.
        `interface Later { make<T>(): <U>(u: U) => T; }`,
        // Two uses of T in one response are one report.
        `interface Pair { pair<T>(): Promise<[T, T]>; }`,
      ].map((code) => ({
        code,
        filename: island,
        errors: [{ messageId: 'matched' }],
      })),
    },
  );
});

test('island/no-generic-port allows a response that a required callback parameter gives', async () => {
  await using workspace = await fixtureWorkspace(workspaceFiles);
  const island = workspace.path('packages/island/src/index.ts');

  typescriptRuleTester().run(
    'no-generic-port',
    plugin.rules['no-generic-port'],
    {
      valid: [
        `interface Database { transaction<T>(work: (transaction: Database) => Promise<T>, options?: { readonly signal?: AbortSignal }): Promise<T>; }`,
        `interface Runner { run<T>(work: () => T): T; }`,
        `type Transaction = <T>(work: (transaction: unknown) => Promise<T>) => Promise<T>;`,
        `interface Call { <T>(work: () => Promise<T>): Promise<T>; }`,
        `interface Mapper { query<T>(sql: string, map: (row: unknown) => T): Promise<T[]>; }`,
        `type Session = { transaction<T>(work: (session: Session) => Promise<T>): Promise<T> };`,
      ].map((code) => ({ code, filename: island })),
      invalid: [
        // An optional callback leaves the stub no T when the caller omits it.
        `interface Cache { get<T>(key: string, load?: () => Promise<T>): Promise<T>; }`,
        // The callback takes T: it gives the stub none.
        `interface Visitor { visit<T>(visit: (value: T) => void): Promise<T>; }`,
        // The T is the input of a function that the callback returns.
        `interface Curried { run<T>(work: () => (value: T) => void): T; }`,
        // A second type parameter that no callback gives.
        `interface Pair { both<T, U>(work: () => Promise<T>): Promise<[T, U]>; }`,
        // A callback of a rest parameter may be absent.
        `interface All { all<T>(...works: (() => Promise<T>)[]): Promise<T[]>; }`,
      ]
        .map((code) => ({
          code,
          filename: island,
          errors: [{ messageId: 'matched' }],
        }))
        .concat({
          // The callback's own T is not the signature's, and the callback is
          // itself generic in its response.
          code: `interface Shadow { run<T>(work: <T>() => T): T; }`,
          filename: island,
          errors: [{ messageId: 'matched' }, { messageId: 'matched' }],
        }),
    },
  );
});

test('island/no-explicit-any reuses typescript-eslint and applies to islands only', async () => {
  await using workspace = await fixtureWorkspace(workspaceFiles);

  typescriptRuleTester().run(
    'no-explicit-any',
    plugin.rules['no-explicit-any'],
    {
      valid: [
        {
          code: `const x: any = 1;`,
          filename: workspace.path('apps/host/src/main.ts'),
        },
      ],
      invalid: [
        {
          code: `const x: any = 1;`,
          filename: workspace.path('packages/island/src/index.ts'),
          errors: [
            {
              messageId: 'unexpectedAny',
              suggestions: [
                {
                  messageId: 'suggestUnknown',
                  output: `const x: unknown = 1;`,
                },
                { messageId: 'suggestNever', output: `const x: never = 1;` },
              ],
            },
          ],
        },
      ],
    },
  );
});
