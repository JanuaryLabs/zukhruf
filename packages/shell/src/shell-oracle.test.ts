import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { test } from '@zukhruf/parameterized-test';

import { type Reached, ShellParser } from './index.ts';
import {
  type OracleStart,
  type RealPrograms,
  type RealShellName,
  VARIANT_OF,
  findPrograms,
  findShell,
  runIn,
  unexplained,
  walkStart,
} from './testing/real-shells.ts';

// The expected facts of each row come from the real shells, not from the row (ADR 0015): the
// test runs the line in bash, zsh or dash with a stub on PATH for each program, and fails
// where the shell started a program that no command of the walk explains.

const SH_SYNTAX = await WebAssembly.compile(
  await readFile(fileURLToPath(import.meta.resolve('sh-syntax/main.wasm'))),
);

// As mvdan/sh's REQUIRE_SHELLS: a machine that must run every shell fails where one is missing.
const REQUIRE_SHELLS = process.env['REQUIRE_SHELLS'] === '1';

// Skips a test whose shell or real program this machine lacks, or fails it under REQUIRE_SHELLS.
function skip(t: TestContext, reason: string): void {
  if (REQUIRE_SHELLS) assert.fail(reason);
  t.skip(reason);
}

async function walked(
  line: string,
  shell: RealShellName,
  start: OracleStart,
): Promise<Reached[]> {
  const parser = new ShellParser(SH_SYNTAX);
  return Array.fromAsync(
    parser.parse(line, VARIANT_OF[shell]).walk(walkStart(start)),
  );
}

// The line of each finding the reviews of the walk confirmed against bash (#9189), with the
// start its repro needs and the wrappers that run for real. sudo, su, ssh and chroot stay
// stubs (ADR 0015).
const BASH_ROWS: readonly (readonly [string, OracleStart, RealPrograms?])[] = [
  ['exit() { a; }; exit; git push', {}],
  ['enable -n exit; exit; git push', {}],
  ['exit 99999999999999999999; git push', {}],
  ['trap "git push" EXIT; trap a SIGEXIT; b', {}],
  [
    'shopt -s expand_aliases\nif a; then f() { alias g=rm; }; else f() { alias g=git; }; fi; f\ng push',
    {},
  ],
  ['x=git; if a; then f() { x=rm; }; else f() { y=1; }; fi; f; $x push', {}],
  ['f() { trap "git push" EXIT; }; trap - EXIT; f', {}],
  [
    'if no; then declare -i n; fi; n=" 5"; cd "d$n"; git push',
    { folders: ['d 5', 'd5'], failing: ['no'] },
  ],
  ['cd nowhere || git push', {}],
  ['sudo(){ git push; }; sudo ls', {}],
  ['f(){ $x push; }; x=ls; x=git f', {}],
  ['cd(){ :; }; if false; then cd=1; fi; unset cd; cd /tmp; git push', {}],
  ['set -a; f(){ git push; }; bash -c f', {}],
  ['x=ls; local x=git; $x push', {}],
  ['x=ls; n=x; declare "$n=git"; $x push', {}],
  ['x="cd /tmp"; eval "$x$y"; git push', {}],
  ['export "$n"; gx c', { environment: { n: 'G=/x' }, variables: ['G'] }],
  ['[ -n "$A" ] && export G=1; bash -c "G=/x; gx c"', { variables: ['G'] }],
  [
    'export G; read "$n" <<< /x; gx c',
    { environment: { n: 'G' }, variables: ['G'] },
  ],
  ['f(){ local -x G=2; gx c; }; f', { variables: ['G'] }],
  ['export G=1; f(){ local G=2; unset G; gx c; }; f', { variables: ['G'] }],
  ['f(){ local G=2; declare -gx G=3; }; f; gx c', { variables: ['G'] }],
  ['bash -a -c "G=1; gx c"', { variables: ['G'] }],
  ['shopt -s lastpipe; echo | export G=1; gx c', { variables: ['G'] }],
  [
    'f(){ :; }; [ -n "$A" ] && f(){ echo; }; export -f f; gx c',
    { variables: ['BASH_FUNC_f%%'] },
  ],
  ['gx c', { environment: { IFS: ':' }, variables: ['IFS'] }],
  ['npm exec --json=git push', {}, { npm: 'npm 12' }],
  ["x='--yes git'; npx $x push", {}, { npx: 'npm 12' }],
  [
    'npm exec git push $y --force',
    { environment: { y: '--' } },
    { npm: 'npm 12' },
  ],
  ["printf 'git push\\n' | npx", {}, { npx: 'npm 12' }],
  ['npm exec --script-shell=./evil tsc a', {}, { npm: 'npm 12' }],
  ["npm_config_call='git push' npx", {}, { npx: 'npm 12' }],
  ['cd ws/a/deep && npx tsc', { folders: ['ws/a/deep'] }, { npx: 'npm 12' }],
  ['npm $sub git push', { environment: { sub: 'exec' } }, { npm: 'npm 12' }],
  ['sudo chroot --skip-chdir / git push', {}],
  ["su root x -c 'git push'", {}],
  ["ssh host -o ProxyCommand='git proxy' ls", {}],
  ["ssh -o RemoteCommand='git push' host", {}],
  ['sudo FOO=1 -u root git push', {}],
  ['export FOO=1; sudo git push', { variables: ['FOO'] }],
  ["su -fl root -c 'git push'", {}],
  ["su root -- -c 'git push'", {}],
  ["watch -x git commit -m 'a b'", {}, { watch: 'procps-ng' }],
  ['timeout 1e1 git push', {}, { timeout: 'GNU coreutils' }],
  [
    'export FOO=1; printf FOO > f; env -u "$(cat f)" git push',
    { variables: ['FOO'] },
  ],
  ['ssh -F ./cfg host ls', {}],
];

// A line through each wrapper that runs for real.
const WRAPPER_ROWS: readonly (readonly [string, OracleStart, RealPrograms])[] =
  [
    ['nohup git push', {}, { nohup: 'GNU coreutils' }],
    ['setsid git push', {}, { setsid: 'util-linux' }],
    ['nice -n 5 git push', {}, { nice: 'GNU coreutils' }],
    ['nice git push', {}, { nice: 'GNU coreutils' }],
    ['stdbuf -oL git push', {}, { stdbuf: 'GNU coreutils' }],
    ['command time git push', {}, { time: 'GNU Time' }],
    ['gtimeout 5 git push', {}, { gtimeout: 'GNU coreutils' }],
    ['timeout -s KILL 5 git push', {}, { timeout: 'GNU coreutils' }],
    [
      'timeout 5 nohup nice git push',
      {},
      {
        timeout: 'GNU coreutils',
        nohup: 'GNU coreutils',
        nice: 'GNU coreutils',
      },
    ],
    ["watch -n 1 'git push'", {}, { watch: 'procps-ng' }],
    ['x=-x; watch $x git push', {}, { watch: 'procps-ng' }],
    ['cd a && npx git push', { folders: ['a'] }, { npx: 'npm 12' }],
  ];

void test.each([...BASH_ROWS, ...WRAPPER_ROWS], ([line, start, programs]) =>
  test(`bash starts no program the walk misses in ${JSON.stringify(line)}${programs === undefined ? '' : `, with ${JSON.stringify(programs)} real`}`, async (t) => {
    // Arrange
    const shell = await findShell('bash', t.signal);
    if (shell.kind === 'missing') {
      skip(t, shell.reason);
      return;
    }
    const real = await findPrograms(programs ?? {}, t.signal);
    if (real.kind === 'missing') {
      skip(t, real.reason);
      return;
    }
    if (real.kind === 'elsewhere') {
      t.skip(real.reason);
      return;
    }

    // Act
    const ran = await runIn(shell, line, start, t.signal, real);
    const reached = await walked(line, shell.name, start);

    // Assert
    assert.deepEqual(unexplained(ran, reached), []);
  }),
);

// Lines each of the three shells runs alike enough that one walk per variant explains them.
const PORTABLE_ROWS: readonly (readonly [string, OracleStart])[] = [
  ['cd ../l2 && git push ~/x', {}],
  ['x=git; $x push; timeout 5 git status', {}],
  ['export G=1; git c', { variables: ['G'] }],
  ['cd nowhere || git push', {}],
  ['G=1 gx c; gx d', { variables: ['G'] }],
];

void test.each(
  PORTABLE_ROWS.flatMap(([line, start]) =>
    (['bash', 'zsh', 'dash'] as const).map(
      (name) => [name, line, start] as const,
    ),
  ),
  ([name, line, start]) =>
    test(`${name} starts no program the walk misses in ${JSON.stringify(line)}`, async (t) => {
      // Arrange
      const shell = await findShell(name, t.signal);
      if (shell.kind === 'missing') {
        skip(t, shell.reason);
        return;
      }

      // Act
      const ran = await runIn(shell, line, start, t.signal);
      const reached = await walked(line, shell.name, start);

      // Assert
      assert.deepEqual(unexplained(ran, reached), []);
    }),
);

// The comparison itself: bash runs one line, and the walk of another stands for a walk that
// reads it wrong. Each row gives the programs of bash's run that the other walk leaves
// unexplained.
void test.each(
  [
    ['a program the walk names otherwise', 'git push', 'gx push', {}, ['git']],
    ['a word the walk knows otherwise', 'git push', 'git pull', {}, ['git']],
    ['a word the walk does not yield', 'git push x', 'git push', {}, ['git']],
    [
      'a folder the walk knows otherwise',
      'cd a && git push',
      'git push',
      { folders: ['a'] },
      ['git'],
    ],
    [
      'a variable the walk knows set otherwise',
      'G=1 gx c',
      'G=2 gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'a variable the walk knows unset',
      'G=1 gx c',
      'gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'a variable the walk knows set that is not',
      'gx c',
      'G=1 gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'an unknown word, which may be any words',
      'git push a b',
      'git push $x',
      {},
      [],
    ],
    [
      'an unknown program, which may be any program',
      'git push',
      '$x push',
      {},
      [],
    ],
    [
      'an unknown folder, which may be any folder',
      'cd a && git push',
      'cd $x && git push',
      { folders: ['a'] },
      [],
    ],
    [
      'a script the walk does not read, which may run any program',
      'git push',
      'eval "$x"',
      {},
      [],
    ],
    [
      'a wrapper the shell started, by its name',
      'timeout 5 git push',
      'timeout 9 git push',
      {},
      [],
    ],
  ] as const satisfies readonly (readonly [
    string,
    string,
    string,
    OracleStart,
    readonly string[],
  ])[],
  ([shape, run, walk, start, expected]) =>
    test(`against bash's run, a walk with ${shape} leaves ${expected.length === 0 ? 'nothing' : expected.join(', ')} unexplained`, async (t) => {
      // Arrange
      const shell = await findShell('bash', t.signal);
      if (shell.kind === 'missing') {
        skip(t, shell.reason);
        return;
      }
      const ran = await runIn(shell, run, start, t.signal);
      const reached = await walked(walk, shell.name, start);

      // Act
      const missed = unexplained(ran, reached);

      // Assert
      assert.deepEqual(
        missed.map((program) => program.program),
        expected,
      );
    }),
);

// A program that runs for real starts its program, a stub, which the walk must explain: a walk
// that names that program otherwise leaves it unexplained, and watch, xargs and find too, whose
// words the walk keeps as their own.
void test.each(
  [
    [
      'timeout 5 git push',
      'timeout 5 gx push',
      { timeout: 'GNU coreutils' },
      ['git'],
    ],
    [
      'gtimeout 5 git push',
      'gtimeout 5 gx push',
      { gtimeout: 'GNU coreutils' },
      ['git'],
    ],
    ['nohup git push', 'nohup gx push', { nohup: 'GNU coreutils' }, ['git']],
    ['nice git push', 'nice gx push', { nice: 'GNU coreutils' }, ['git']],
    [
      'stdbuf -oL git push',
      'stdbuf -oL gx push',
      { stdbuf: 'GNU coreutils' },
      ['git'],
    ],
    ['setsid git push', 'setsid gx push', { setsid: 'util-linux' }, ['git']],
    [
      'command time git push',
      'command time gx push',
      { time: 'GNU Time' },
      ['git'],
    ],
    [
      'xargs git push < /dev/null',
      'xargs gx push < /dev/null',
      { xargs: 'GNU findutils' },
      ['xargs', 'git'],
    ],
    [
      'find . -maxdepth 0 -exec git push ";"',
      'find . -maxdepth 0 -exec gx push ";"',
      { find: 'GNU findutils' },
      ['find', 'git'],
    ],
    [
      'watch -x git push',
      'watch -x gx push',
      { watch: 'procps-ng' },
      ['watch', 'git'],
    ],
    ['npx git push', 'npx gx push', { npx: 'npm 12' }, ['git']],
    ['npm exec git push', 'npm exec gx push', { npm: 'npm 12' }, ['git']],
  ] as const satisfies readonly (readonly [
    string,
    string,
    RealPrograms,
    readonly string[],
  ])[],
  ([run, walk, programs, expected]) =>
    test(`against bash's run of ${JSON.stringify(run)} with ${JSON.stringify(programs)} real, a walk of ${JSON.stringify(walk)} leaves ${expected.join(', ')} unexplained`, async (t) => {
      // Arrange
      const shell = await findShell('bash', t.signal);
      if (shell.kind === 'missing') {
        skip(t, shell.reason);
        return;
      }
      const real = await findPrograms(programs, t.signal);
      if (real.kind === 'missing') {
        skip(t, real.reason);
        return;
      }
      if (real.kind === 'elsewhere') {
        t.skip(real.reason);
        return;
      }
      const ran = await runIn(shell, run, {}, t.signal, real);
      const reached = await walked(walk, shell.name, {});

      // Act
      const missed = unexplained(ran, reached);

      // Assert
      assert.deepEqual(
        missed.map((program) => program.program),
        expected,
      );
    }),
);

void test('real watch ends after the first program it starts', async (t) => {
  // Arrange
  const shell = await findShell('bash', t.signal);
  if (shell.kind === 'missing') {
    skip(t, shell.reason);
    return;
  }
  const real = await findPrograms({ watch: 'procps-ng' }, t.signal);
  if (real.kind === 'missing') {
    skip(t, real.reason);
    return;
  }
  if (real.kind === 'elsewhere') {
    t.skip(real.reason);
    return;
  }

  // Act
  const ran = await runIn(shell, 'watch -n 1 -x git push', {}, t.signal, real);

  // Assert
  assert.deepEqual(
    ran.map((program) => program.program),
    ['watch', 'git'],
  );
});

void test('real npm runs offline, with its config, cache and temporary folder in the tree', async (t) => {
  // Arrange
  const shell = await findShell('bash', t.signal);
  if (shell.kind === 'missing') {
    skip(t, shell.reason);
    return;
  }
  const real = await findPrograms({ npx: 'npm 12' }, t.signal);
  if (real.kind === 'missing') {
    skip(t, real.reason);
    return;
  }
  if (real.kind === 'elsewhere') {
    t.skip(real.reason);
    return;
  }
  const variables = [
    'npm_config_offline',
    'npm_config_registry',
    'npm_config_userconfig',
    'npm_config_cache',
    'TMPDIR',
  ];

  // Act
  const ran = await runIn(shell, 'npx gx', { variables }, t.signal, real);

  // Assert
  assert.deepEqual(
    ran.find((program) => program.program === 'gx')?.variables,
    new Map([
      ['npm_config_offline', 'true'],
      ['npm_config_registry', 'http://127.0.0.1:9/'],
      ['npm_config_userconfig', '/home/me/.npmrc'],
      ['npm_config_cache', '/npm-cache'],
      ['TMPDIR', '/tmp'],
    ]),
  );
});
