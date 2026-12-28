import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { BinCmdOperator } from 'sh-syntax';

import { TemporaryFiles } from '@zukhruf/fs';
import { suite, test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  type EnvironmentValue,
  type ExecutionEnvironment,
  type PathFrame,
  type ProgramCommand,
  ShellParser,
  ShellSyntaxError,
  type ShellVariant,
  type Start,
  type Word,
} from './index.ts';
import { nth } from './nth.ts';

// sh-syntax's main.wasm, compiled once: the test file is the host that loads it.
const SH_SYNTAX = await WebAssembly.compile(
  await readFile(fileURLToPath(import.meta.resolve('sh-syntax/main.wasm'))),
);

// A clean start environment.
const CLEAN = { variables: new Map(), rest: 'unset' } as const;

const START: Start = {
  cwd: '/start',
  environment: {
    variables: new Map([['HOME', { kind: 'set', value: '/home/me' }]]),
    rest: 'unset',
  },
};

// A start in /a/b whose environment's PWD names it through the link /l2, and one whose
// environment gives CDPATH.
const LINKED: Start = {
  cwd: '/a/b',
  environment: {
    variables: new Map([
      ['HOME', { kind: 'set', value: '/home/me' }],
      ['PWD', { kind: 'set', value: '/l2' }],
    ]),
    rest: 'unset',
  },
};
const WITH_CDPATH: Start = {
  cwd: '/start',
  environment: {
    variables: new Map([
      ['HOME', { kind: 'set', value: '/home/me' }],
      ['CDPATH', { kind: 'set', value: '/a' }],
    ]),
    rest: 'unset',
  },
};

// The values of an environment.
const UNKNOWN = { kind: 'unknown' } as const;
const MAYBE_UNSET = { kind: 'maybe-unset' } as const;
const UNSET = { kind: 'unset' } as const;
const setTo = (value: string) => ({ kind: 'set', value }) as const;

// What bash exports as it starts in /start whatever its environment gives: PWD, SHLVL and
// `_` (`env -i bash -c env` prints PWD=/start, SHLVL=0 and `_`, bash 5.3.9).
const BASH_EXPORTS = {
  PWD: setTo('/start'),
  SHLVL: UNKNOWN,
  _: UNKNOWN,
} as const;

// A start in /start whose environment gives HOME and `variables`, and `rest`.
const startWith = (
  variables: readonly (readonly [string, EnvironmentValue])[],
  rest: 'unset' | 'unknown' = 'unset',
): Start => ({
  cwd: '/start',
  environment: {
    variables: new Map([['HOME', setTo('/home/me')], ...variables]),
    rest,
  },
});

const wordText = (word: Word) =>
  word.kind === 'known' ? word.value : word.text;

// One line per simple command, in order: depth and variant, folder (or the remote
// machine), stdout, and the program word with its arguments.
async function commands(
  text: string,
  start: Start = START,
  variant: ShellVariant = 'bash',
): Promise<string[]> {
  const seen: string[] = [];
  for await (const item of new ShellParser(SH_SYNTAX)
    .parse(text, variant)
    .walk(start)) {
    if (item.kind !== 'program' && item.kind !== 'unknown-program') continue;
    const place =
      item.place.kind === 'local' ? String(item.place.cwd) : item.place.via;
    seen.push(
      `${item.depth}:${item.script.variant} ${place} ${item.stdout} ${[item.program, ...item.args].map(wordText).join(' ')}`,
    );
  }
  return seen;
}

async function programs(
  text: string,
  start: Start = START,
): Promise<ProgramCommand[]> {
  return (
    await Array.fromAsync(
      new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(start),
    )
  ).filter((item) => item.kind === 'program');
}

suite('ShellParser.parse', () => {
  void test.each(
    [
      [
        'an unclosed quote',
        'echo "unclosed',
        'bash',
        1,
        6,
        'reached EOF without closing quote `"`',
      ],
      [
        'a syntax error on the second line',
        'ls\n  echo $(date',
        'bash',
        2,
        8,
        'reached EOF without matching `$(` with `)`',
      ],
      [
        'a zsh feature in bash',
        'echo ${(f)x}',
        'bash',
        1,
        6,
        'parameter expansion flags are a zsh feature; tried parsing as bash',
      ],
      [
        'a bash feature in zsh',
        'echo ${!x}',
        'zsh',
        1,
        6,
        '`${!foo}` is a bash/mksh feature; tried parsing as zsh',
      ],
    ] as const,
    ([shape, text, variant, line, column, reason]) =>
      test(`throws ShellSyntaxError at its line and column from 1, with the reason of mvdan/sh, for ${shape}`, () => {
        // Act
        const parsing = () => new ShellParser(SH_SYNTAX).parse(text, variant);

        // Assert
        assert.throws(parsing, (error) => {
          assert.ok(error instanceof ShellSyntaxError);
          assert.deepEqual(
            [error.text, error.variant, error.line, error.column, error.reason],
            [text, variant, line, column, reason],
          );
          assert.equal(
            error.message,
            `${variant} ${line}:${column}: ${reason}`,
          );
          return true;
        });
      }),
  );

  test('a failure of the parser that is no syntax error propagates as it is', () => {
    // Arrange
    const deep = `${'( '.repeat(3000)}true${' )'.repeat(3000)}`;

    // Act
    const parsing = () => new ShellParser(SH_SYNTAX).parse(deep, 'bash');

    // Assert
    assert.throws(parsing, RangeError);
  });

  // Where the overflow lands depends on how deep the stack already is: inside the Go
  // runtime's allocator it leaves the runtime broken for the parses after it. Every 61st
  // depth makes about 150 overflows, of which a few land there on every run.
  test('a failure of the parser leaves its next parse readable, wherever the stack overflows', () => {
    // Arrange
    const shell = new ShellParser(SH_SYNTAX);
    const deep = `${'( '.repeat(3000)}true${' )'.repeat(3000)}`;
    const at = (depth: number, act: () => void): void => {
      if (depth === 0) act();
      else at(depth - 1, act);
    };
    const later: string[] = [];

    // Act
    for (let depth = 0; depth < 9000; depth += 61) {
      const tried = { parse: false };
      try {
        at(depth, () => {
          tried.parse = true;
          shell.parse(deep, 'bash');
        });
      } catch (error) {
        // The stack ran out before the parse: no deeper start is left to try.
        if (!tried.parse) break;
        if (!(error instanceof RangeError)) later.push(String(error));
      }
      try {
        later.push(shell.parse('git status', 'bash').file.type);
      } catch (error) {
        later.push(String(error));
      }
    }

    // Assert
    assert.ok(later.length >= 100, `${later.length} overflows`);
    assert.deepEqual(
      later.filter((result) => result !== 'File'),
      [],
    );
  });

  // A bundling host ships its bundle and sh-syntax's main.wasm, with no node_modules: the
  // bundle holds the package with its dependencies, and nothing resolves the package
  // sh-syntax. esbuild bundles the built package as the hosts do, with the require shim
  // that nopt and @npmcli/config need in an ES module; the resolve hook inlines
  // sh-syntax/sync, which a host's build points at its own main.wasm. After an overflow
  // breaks the runtime, the next one starts from the module the host gave, not from a
  // main.wasm the package would look up.
  test('a parser restarts from the module of its host in a bundle with no node_modules', async (t) => {
    // Arrange
    const dist = fileURLToPath(new URL('../dist', import.meta.url));
    await using bundle = await new TemporaryFiles().directory('shell-bundle-', {
      files: {
        'package.json': '{"type":"module"}',
        'main.wasm': await readFile(
          fileURLToPath(import.meta.resolve('sh-syntax/main.wasm')),
        ),
        'host.js': `import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'sh-syntax/sync'
      ? { url: ${JSON.stringify(import.meta.resolve('sh-syntax/sync'))}, shortCircuit: true }
      : next(specifier, context),
});
const { ShellParser } = await import('./shell.js');
const shell = new ShellParser(
  await WebAssembly.compile(readFileSync(new URL('./main.wasm', import.meta.url))),
);
const deep = '( '.repeat(3000) + 'true' + ' )'.repeat(3000);
const at = (depth, act) => (depth === 0 ? act() : at(depth - 1, act));
const later = [];
for (let depth = 0; depth < 9000; depth += 61) {
  let parsed = false;
  try {
    at(depth, () => {
      parsed = true;
      shell.parse(deep, 'bash');
    });
  } catch (error) {
    if (!parsed) break;
    if (!(error instanceof RangeError)) later.push(String(error));
  }
  try {
    later.push(shell.parse('git status', 'bash').file.type);
  } catch (error) {
    later.push(String(error));
  }
}
console.log(JSON.stringify(later));
`,
      },
    });
    await build({
      entryPoints: [join(dist, 'index.js')],
      outfile: join(bundle.path, 'shell.js'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['sh-syntax/sync'],
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
      logLevel: 'silent',
    });

    // Act
    const run = await new Command(
      process.execPath,
      [join(bundle.path, 'host.js')],
      { env: process.env, clock: globalThis, cwd: bundle.path },
    ).run({ signal: t.signal });

    // Assert
    assert.equal(run.exitCode, 0, run.output);
    const later: unknown = JSON.parse(
      run.stdout.trim().split('\n').at(-1) ?? '',
    );
    assert.ok(Array.isArray(later), run.output);
    assert.ok(later.length >= 100, run.output);
    assert.deepEqual(
      later.filter((result) => result !== 'File'),
      [],
    );
  });

  // The walk loads npm's option parser (nopt and @npmcli/config) on the first npm or npx
  // it reads (ADR 0013). A host process that walks the built package records each module
  // it resolves.
  void test.each(
    [
      ['a line with no npm runner', 'cd /tmp && git status | tail -3', []],
      ['a line with npx', 'npx tsc --noEmit', ['@npmcli/config', 'nopt']],
      ['a line with npm exec', 'npm exec -- tsc', ['@npmcli/config', 'nopt']],
    ] as const,
    ([shape, text, expected]) =>
      test(`walking ${shape} loads ${expected.length === 0 ? 'none' : 'each'} of npm's parser modules`, async (t) => {
        // Arrange
        await using host = await new TemporaryFiles().directory('shell-lazy-', {
          files: {
            'host.js': `import { registerHooks } from 'node:module';
const resolved = new Set();
registerHooks({
  resolve: (specifier, context, next) => {
    const result = next(specifier, context);
    const name = /\\/node_modules\\/(nopt|@npmcli\\/config)\\//.exec(result.url)?.[1];
    if (name !== undefined) resolved.add(name);
    return result;
  },
});
const { ShellParser } = await import(${JSON.stringify(import.meta.resolve('../dist/index.js'))});
const shell = await ShellParser.load();
const items = await Array.fromAsync(
  shell
    .parse(process.argv[2], 'bash')
    .walk({ cwd: '/work', environment: { variables: new Map(), rest: 'unset' } }),
);
if (!items.some((item) => item.kind === 'program')) throw new Error('no program');
console.log(JSON.stringify([...resolved].sort()));
`,
          },
        });

        // Act
        const run = await new Command(
          process.execPath,
          [join(host.path, 'host.js'), text],
          { env: process.env, clock: globalThis, cwd: host.path },
        ).run({ signal: t.signal });

        // Assert
        assert.equal(run.exitCode, 0, run.output);
        const resolved: unknown = JSON.parse(
          run.stdout.trim().split('\n').at(-1) ?? '',
        );
        assert.deepEqual(resolved, expected);
      }),
  );

  // The walk asks for npm's parser where it first meets npm: a loop's silent passes, the
  // left side of a pipe whose output the walk reads, a wrapper's command, or a nested
  // shell; it reads each npm runner after that with the same parser.
  void test.each(
    [
      ['a loop body', 'while read f; do npx tsc "$f"; done', ['read', 'tsc']],
      ['the left side of a pipe', 'npx echo git | sh', ['echo', 'sh', 'git']],
      ['a wrapper', 'sudo npx tsc', ['tsc']],
      ['a nested shell', `bash -c 'npx tsc'`, ['bash', 'tsc']],
      ['two runners', 'npx tsc; npm exec -- eslint', ['tsc', 'eslint']],
    ] as const,
    ([place, text, expected]) =>
      test(`walks npx first met in ${place}`, async () => {
        // Act
        const names = (await programs(text)).map(({ name }) => name);

        // Assert
        assert.deepEqual(names, expected);
      }),
  );

  test('a module that is not the parser of sh-syntax throws when the parser is made', async () => {
    // Arrange
    const empty = await WebAssembly.compile(
      new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );

    // Act
    const making = () => new ShellParser(empty);

    // Assert
    assert.throws(making, TypeError);
  });

  test('a parser loaded from the sh-syntax installed beside the package parses a line', async () => {
    // Act
    const shell = await ShellParser.load();

    // Assert
    assert.deepEqual(
      (await Array.fromAsync(shell.parse('git push', 'bash').walk(START)))
        .filter((item) => item.kind === 'program')
        .map((item) => item.name),
      ['git'],
    );
  });

  test('keeps the text, the variant and the tree', () => {
    // Act
    const line = new ShellParser(SH_SYNTAX).parse('echo ✓ && ls', 'zsh');

    // Assert
    assert.deepEqual(
      [line.text, line.variant, line.file.stmts.length],
      ['echo ✓ && ls', 'zsh', 1],
    );
  });
});

suite('walk', () => {
  test('gives the commands of the README example, in run order', async () => {
    // Arrange
    const line = new ShellParser(SH_SYNTAX).parse(
      `env FOO=1 timeout 5 git -C x commit -m "a b" && bash -c 'rm -rf y' | tee z; eval "git push"`,
      'bash',
    );
    const seen: unknown[] = [];

    // Act
    for await (const reached of line.walk({
      cwd: '/work',
      environment: CLEAN,
    }))
      if (reached.kind === 'program')
        seen.push([
          reached.depth,
          reached.name,
          reached.args.map((w) => w.text),
        ]);

    // Assert
    assert.deepEqual(seen, [
      [0, 'git', ['-C', 'x', 'commit', '-m', 'a b']],
      [0, 'bash', ['-c', 'rm -rf y']],
      [1, 'rm', ['-rf', 'y']],
      [0, 'tee', ['z']],
      [0, 'eval', ['git push']],
      [0, 'git', ['push']],
    ]);
  });

  void test.each(
    [
      ['eval of a word it does not know', 'eval "$x"', 'eval'],
      ['env -S of a string it does not know', 'env -S "$x"', 'env'],
      ['npx -c of a script it does not know', 'npx -c "$x"', 'npx'],
      [
        'npm exec --call of a script it does not know',
        'npm exec --call="$x"',
        'npm',
      ],
    ] as const,
    ([shape, text, by]) =>
      test(`yields an unwalked script for ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        const last = items.at(-1);
        assert.equal(last?.kind, 'unwalked');
        assert.deepEqual([last.reason, last.by.name], ['unknown-text', by]);
      }),
  );

  // env -S puts the words of its string in place of the option and the string, and goes on
  // reading its options from them (coreutils src/env.c parse_split_string; Apple shell_cmds
  // env/envopts.c split_spaces).
  void test.each(
    [
      ['a string', "env -S 'git push'", ['git', 'push']],
      [
        'a shebang with options of the program after the string',
        '/usr/bin/env -S node --import ./a.ts --import ./b.ts x.js',
        ['node', '--import', './a.ts', '--import', './b.ts', 'x.js'],
      ],
      [
        'a string that holds options of the program',
        "env -S 'node --watch' x.js",
        ['node', '--watch', 'x.js'],
      ],
      ['a string in the word of -S', "env -S'node x'", ['node', 'x']],
      ['a string in a cluster', "env -iS 'node x'", ['node', 'x']],
      ['--split-string=', "env --split-string='node x' y", ['node', 'x', 'y']],
      ['--split-string', "env --split-string 'node x' y", ['node', 'x', 'y']],
      ['an empty string', "env -S '' -i node x", ['node', 'x']],
      ['-S in the string of -S', `env -S '-S "node a"' b`, ['node', 'a', 'b']],
      ['-S after -S', "env -S -i -S 'node x'", ['node', 'x']],
      [
        'the blanks between words',
        "env -S ' node\ta\nb\vc\fd\re  f '",
        ['node', 'a', 'b', 'c', 'd', 'e', 'f'],
      ],
      [
        'quotes',
        `env -S "node 'a b' \\"c d\\" '' \\"e'f\\" 'g\\"h' i'j'k"`,
        ['node', 'a b', 'c d', '', "e'f", 'g"h', 'ijk'],
      ],
      [
        'each escape outside quotes',
        String.raw`env -S 'node a\_b\_ c \# \$x \" \\ d\fe\nf\rg\th\vi'`,
        ['node', 'a', 'b', 'c', '#', '$x', '"', '\\', 'd\fe\nf\rg\th\vi'],
      ],
      [
        'an escaped single quote outside quotes',
        String.raw`env -S "node \\'a"`,
        ['node', "'a"],
      ],
      [
        'each escape in double quotes',
        String.raw`env -S 'node "a\_b\#\$x\"\\\fc\nd\re\tf\vg"'`,
        ['node', 'a b#$x"\\\fc\nd\re\tf\vg'],
      ],
      [
        'the two escapes in single quotes, and no other',
        String.raw`env -S "node 'a\\'b\\\\c\\_d\\ne\${HOME}'"`,
        ['node', String.raw`a'b\c\_d\ne${'$'}{HOME}`],
      ],
      [
        String.raw`a \c, which ends the string`,
        String.raw`env -S 'node a\cb c' d`,
        ['node', 'a', 'd'],
      ],
      [
        'a comment, which ends the string',
        "env -S 'node a#b #c d' e",
        ['node', 'a#b', 'e'],
      ],
      [
        'the operators of a shell, which are plain characters to env',
        "env -S 'node a; git push | b && c > d `f` *' g",
        [
          ...['node', 'a;', 'git', 'push', '|', 'b', '&&', 'c', '>', 'd'],
          ...['`f`', '*', 'g'],
        ],
      ],
      [
        'a variable the environment sets',
        "export P='a  b'; env -S 'node ${P} x${P}y'",
        ['node', 'a  b', 'xa  by'],
      ],
      [
        'a variable that the command sets',
        "P=a env -S 'node ${P}'",
        ['node', 'a'],
      ],
      [
        'a variable that an env before it sets',
        "env P=a env -S 'node ${P}'",
        ['node', 'a'],
      ],
      // Both owners empty the environment after they read every option.
      [
        'a variable that an env -i before -S does not unset yet',
        "export P=a; env -i -S 'node ${P}'",
        ['node', 'a'],
      ],
      [
        'an empty variable inside a word',
        `export P=; env -S 'node a\${P} "\${P}"'`,
        ['node', 'a', ''],
      ],
      [
        'a word after the string that makes two fields',
        "x='A=1 git'; env -S '-u B' $x push",
        ['git', 'push'],
      ],
      ['a wrapper in the string', "env -S 'nice -n 5' node x", ['node', 'x']],
      ['npx before env', "npx env -S 'node --yes' x", ['node', '--yes', 'x']],
      // GNU env takes any word that holds a `=` for an assignment (env.c main).
      ['a word that starts with =', "env -S '=x node a'", ['node', 'a']],
      [
        'a word that starts with = after -S',
        "env '-S=A node' a",
        ['node', 'a'],
      ],
      ['a string that env refuses', `env -S 'node "a'`, null],
      ['an unknown escape', String.raw`env -S 'node \q'`, null],
      ['a backslash at the end', String.raw`env -S 'node a\'`, null],
      [
        String.raw`a \c in double quotes`,
        String.raw`env -S 'node "a\cb"'`,
        null,
      ],
      ['a $ without braces', "env -S 'node $HOME'", null],
      ['a ${ with no name', "env -S 'node ${1}'", null],
    ] as const,
    ([shape, text, command]) =>
      test(`reads env -S of ${shape} as env does`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        const ran = items.flatMap((item) => {
          if (item.kind === 'script') return [];
          if (item.kind !== 'program') return [item.kind];
          if (item.name === 'export') return [];
          return [[item.program, ...item.args].map(wordText)];
        });
        // env stops with a usage error on a string it refuses, so it is the program that
        // runs, with its words as written.
        const refused = [
          'env',
          '-S',
          text.slice("env -S '".length, -"'".length),
        ];
        assert.deepEqual(ran, [command ?? refused]);
      }),
  );

  test('gives the command of env -S the environment and folder of the options in its string', async () => {
    // Act
    const [command] = await programs(
      "env -u HOME -S '-i -C /a A=1 node' > log",
      START,
    );

    // Assert
    assert.equal(command?.name, 'node');
    assert.equal(command.place.kind, 'local');
    assert.deepEqual(command.place.environment, {
      variables: new Map([['A', setTo('1')]]),
      rest: 'unset',
    });
    assert.equal(command.place.cwd, '/a');
    assert.deepEqual(
      command.wrappers.map(({ name, words }) => [name, ...words.map(wordText)]),
      [['env', '-u', 'HOME', '-i', '-C', '/a', 'A=1']],
    );
    assert.deepEqual(
      command.redirects.map(({ op }) => op),
      ['>'],
    );
  });

  void test.each(
    [
      [
        'a shell that a pipe feeds',
        "echo 'git push' | env -S 'bash -x'",
        ['echo git push', 'bash -x', 'git push'],
      ],
      [
        'a command that find starts',
        "find . -exec env -S 'git push' ';'",
        ['find . -exec env -S git push ;', 'git push'],
      ],
      [
        'a program that docker starts',
        "docker run img env -S 'git push'",
        ['docker run img env -S git push', 'git push'],
      ],
      ['sudo in front of it', "sudo env -S 'git push'", ['git push']],
      [
        'a sudo -s that ended before it',
        "sudo -s gx; env -S 'git push'",
        ['gx', 'git push'],
      ],
      [
        'a function named env, which gets the words as the shell makes them',
        `env() { git "$2"; }; env -S 'a b'`,
        ['env -S a b', 'git a b'],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`reads env -S with ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        const seen = items.flatMap((item) => {
          if (item.kind === 'script') return [];
          return item.kind === 'program'
            ? [[item.program, ...item.args].map(wordText).join(' ')]
            : [item.kind];
        });
        assert.deepEqual(seen, expected);
      }),
  );

  void test.each(
    [
      ['a variable that is not set', "env -S 'node ${P}'"],
      ['a variable that is not set in a word', "env -S 'node a${P}'"],
      [
        'a variable whose value the walk does not know',
        "export P=$(a); env -S 'node ${P}'",
      ],
      // Apple's env unsets as it reads -u, before -S (env.c main); GNU env after every
      // option (unset_envvars).
      [
        'a variable that a -u before it unsets',
        "export P=a; env -u P -S 'node ${P}'",
      ],
      // A blank after a backslash is itself to Apple's env, and an error to GNU env.
      ['an escaped blank', String.raw`env -S 'node a\ b'`],
      // GNU env makes an empty word of an empty variable, and Apple's env none.
      ['an empty variable alone in a word', "export P=; env -S 'node ${P}'"],
      // Apple's env reads options after a `-`, and GNU env the program.
      ['a string after a -', "env - -S 'node x'"],
      // The environment of what xargs, find and docker start is not the line's.
      [
        'a variable in what xargs starts',
        "export P=a; xargs env -S 'node ${P}'",
      ],
      [
        'a variable in a container',
        "export P=a; docker run img env -S 'node ${P}'",
      ],
    ] as const,
    ([shape, text]) =>
      test(`yields an unwalked script for env -S with ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        const last = items.at(-1);
        assert.equal(last?.kind, 'unwalked');
        assert.deepEqual([last.reason, last.by.name], ['unknown-text', 'env']);
        assert.ok(
          !items.some(
            (item) => item.kind === 'program' && item.name === 'node',
          ),
        );
      }),
  );

  // xargs puts words of its input in the command it starts (-I, -i, -J) or after it, which
  // the walk does not read (#9234), and sudo -s and -i give the words to the user's shell,
  // which expands each `$` in them (#11883), so the walk names no program behind an env -S
  // there.
  void test.each(
    [
      ["xargs -I{} env -S '{}'", ['xargs -I{} env -S {}', 'env -S {}']],
      ["sudo -s env -S '$SHELL push'", ['env -S $SHELL push']],
      ["sudo -i env -S '$SHELL push'", ['env -S $SHELL push']],
      ["sudo --shell env -S 'git push'", ['env -S git push']],
      ["sudo -u me --login env -S 'git push'", ['env -S git push']],
      ["sudo -s nice env -S 'git push'", ['env -S git push']],
      ["env -S 'sudo -s env -S git' push", ['env -S git push']],
      [
        `sudo -s bash -c 'env -S "git push"'`,
        ['bash -c env -S "git push"', 'env -S git push'],
      ],
      [
        `sudo -s flock f -c 'env -S "git push"'`,
        ['flock f -c env -S "git push"', 'env -S git push'],
      ],
      [
        "find . -exec sudo -s env -S 'git push' ';'",
        ['find . -exec sudo -s env -S git push ;', 'env -S git push'],
      ],
      [
        `docker exec c sudo -s bash -c 'env -S "git push"'`,
        ['docker exec c sudo -s bash -c env -S "git push"', 'env -S git push'],
      ],
      ["xargs -i env -S '{}'", ['xargs -i env -S {}', 'env -S {}']],
      ["xargs -I% env -S '%'", ['xargs -I% env -S %', 'env -S %']],
      ["xargs -J X env -S 'X'", ['xargs -J X env -S X', 'env -S X']],
      [
        "xargs -I{} env -S 'gx {}'",
        ['xargs -I{} env -S gx {}', 'env -S gx {}'],
      ],
      [
        `xargs -I{} env -S 'bash -c "{}"'`,
        ['xargs -I{} env -S bash -c "{}"', 'env -S bash -c "{}"'],
      ],
      [
        "xargs -I git env -S 'git push'",
        ['xargs -I git env -S git push', 'env -S git push'],
      ],
      ["xargs env -S 'A=1'", ['xargs env -S A=1', 'env -S A=1']],
      ["xargs env -S ''", ['xargs env -S ', 'env -S ']],
      ["xargs env -S '-u'", ['xargs env -S -u', 'env -S -u']],
      ["xargs env -S 'git push'", ['xargs env -S git push', 'env -S git push']],
      [
        "xargs nice env -S 'git push'",
        ['xargs nice env -S git push', 'env -S git push'],
      ],
      ["env -S 'xargs env -S {}'", ['xargs env -S {}', 'env -S {}']],
      [
        "xargs find . -exec env -S 'git push' ';'",
        [
          'xargs find . -exec env -S git push ;',
          'find . -exec env -S git push ;',
          'env -S git push',
        ],
      ],
      [
        `xargs -I{} bash -c "env -S '{}'"`,
        ["xargs -I{} bash -c env -S '{}'", "bash -c env -S '{}'", 'env -S {}'],
      ],
      [
        `xargs bash -c 'env -S "A=1" "$@"' _`,
        [
          'xargs bash -c env -S "A=1" "$@" _',
          'bash -c env -S "A=1" "$@" _',
          'env -S A=1',
        ],
      ],
      [
        `xargs -I{} bash -c 'f() { eval "env -S {}"; }; f'`,
        [
          'xargs -I{} bash -c f() { eval "env -S {}"; }; f',
          'bash -c f() { eval "env -S {}"; }; f',
          'f',
          'eval env -S {}',
          'env -S {}',
        ],
      ],
    ] as const,
    ([text, expected]) =>
      test(`yields an unwalked script for an env -S whose words are not as written in ${JSON.stringify(text)}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        const seen = items.flatMap((item) => {
          if (item.kind === 'script') return [];
          return item.kind === 'unwalked'
            ? [`${item.reason} by ${item.by.name}`]
            : [[item.program, ...item.args].map(wordText).join(' ')];
        });
        assert.deepEqual(seen, [...expected, 'unknown-text by env']);
      }),
  );

  test('yields an unwalked script for an env -S that makes itself again without end', async () => {
    // Act
    const items = await Array.fromAsync(
      new ShellParser(SH_SYNTAX)
        .parse("export P='-S${P}'; env -S '${P}'", 'bash')
        .walk(START),
    );

    // Assert
    const last = items.at(-1);
    assert.equal(last?.kind, 'unwalked');
    assert.deepEqual([last.reason, last.by.name], ['depth', 'env']);
  });

  void test.each(
    [
      [
        'a bash -c word with a value it does not know',
        'bash -c "git $x"',
        'unknown-text',
        'bash',
      ],
      [
        'a bash -c word that is a value it does not know',
        'bash -c "$x"',
        'unknown-text',
        'bash',
      ],
      [
        'a heredoc fed to bash whose value it does not know',
        'bash <<EOF\ngit $x\nEOF',
        'unknown-text',
        'bash',
      ],
      [
        'a here-string fed to bash whose value it does not know',
        'bash <<< "git $x"',
        'unknown-text',
        'bash',
      ],
      [
        'pnpx -c of a script it does not know',
        'pnpx -c "git $x"',
        'unknown-text',
        'pnpx',
      ],
      // pnpm's -c takes no value, and "pnpm reads its own options up to the command name, before
      // or after the exec keyword" (pnpm.io/cli/exec): with x=--resume-from,
      // `pnpm exec -c "$x" a 'git push'` runs git push.
      [
        'pnpm exec in shell mode of a word that may be its option',
        'pnpm exec -c "$x"',
        'unknown-option',
        'pnpm',
      ],
      [
        'pnpx in shell mode of a word that may be its option',
        'pnpx -c "$x"',
        'unknown-option',
        'pnpx',
      ],
      [
        'pnpm exec in shell mode of a script it does not know',
        'pnpm exec -c "git $x"',
        'unknown-text',
        'pnpm',
      ],
      [
        'pnpm exec in shell mode of a word after --',
        'pnpm exec -c -- "$x"',
        'unknown-text',
        'pnpm',
      ],
      [
        'flock -c of a script it does not know',
        'flock f -c "$x"',
        'unknown-text',
        'flock',
      ],
      [
        'script -c of a script it does not know',
        'script -c "$x"',
        'unknown-text',
        'script',
      ],
      [
        "ssh's command with a value it does not know",
        'ssh h "git $x"',
        'unknown-text',
        'ssh',
      ],
      [
        "watch's command with a value it does not know",
        'watch "git $x"',
        'unknown-text',
        'watch',
      ],
      [
        'an ssh -o option it does not know',
        'ssh -o "$x" h',
        'unknown-text',
        'ssh',
      ],
      [
        'a program output piped into bash',
        'curl https://x | bash',
        'unknown-text',
        'bash',
      ],
      [
        'a file piped into sh -s',
        'cat script.sh | sh -s',
        'unknown-text',
        'sh',
      ],
      [
        'an echo of a value it does not know piped into bash',
        'echo "git $x" | bash',
        'unknown-text',
        'bash',
      ],
      [
        'a file fed to ssh with <',
        'ssh host < script.sh',
        'unknown-text',
        'ssh',
      ],
      ['a file piped into ssh', 'cat s.sh | ssh h', 'unknown-text', 'ssh'],
      ['a file fed to bash with <', 'bash < script.sh', 'unknown-text', 'bash'],
      // bash 5.3.9 runs each shell's script from the stdin the exec left it.
      [
        'a shell after an exec that opens a file',
        'exec < s.sh; bash',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after an exec that opens a file on 0',
        'exec 0< s.sh; bash',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after an exec that copies a descriptor to 0',
        'exec 3< s.sh; exec 0>&3; bash',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after an exec with a here-string',
        "exec <<< 'git push'; bash",
        'unknown-text',
        'bash',
      ],
      [
        'a shell that a function starts after an exec',
        'exec < s.sh; r() { env -u A "$@"; }; r bash -x',
        'unknown-text',
        'bash',
      ],
      [
        'a shell in the function of the exec',
        'r() { exec < s.sh; env -u A "$@"; }; r bash -x',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after a call of a function with an exec',
        'f() { exec < s.sh; }; f; bash',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after an exec on one path',
        'if a; then exec < s.sh; fi; bash',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after an exec with a second redirection that may fail',
        'exec < s.sh 3< f; bash',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after a second exec that may fail',
        'exec < s.sh; exec < f; bash',
        'unknown-text',
        'bash',
      ],
      [
        'a shell in a piped group after an exec',
        "echo 'rm x' | { exec < s.sh; bash; }",
        'unknown-text',
        'bash',
      ],
      [
        'a shell in a loop before the exec of its body',
        'while a; do bash; exec < s.sh; done',
        'unknown-text',
        'bash',
      ],
      [
        'a shell in a substitution after an exec',
        'exec < s.sh; x=$(bash)',
        'unknown-text',
        'bash',
      ],
      [
        'a shell after an exec of a word that makes no field',
        'x=; exec $x < s.sh; bash',
        'unknown-text',
        'bash',
      ],
      [
        'ssh with no command after an exec',
        'exec < s.sh; ssh h',
        'unknown-text',
        'ssh',
      ],
      [
        'su with no command after an exec',
        'exec < s.sh; su u',
        'unknown-text',
        'su',
      ],
      [
        'npx with no command after an exec',
        'exec < s.sh; npx',
        'unknown-text',
        'npx',
      ],
      [
        'an unread shell after an exec',
        'exec < s.sh; csh',
        'unread-shell',
        'csh',
      ],
      [
        'a text it does not know piped into a shell in a group',
        'echo "$x" | { bash; }',
        'unknown-text',
        'bash',
      ],
      [
        'a trap action it does not know',
        'trap "$x" EXIT',
        'unknown-text',
        'trap',
      ],
      [
        'su -c of a script it does not know',
        'su root -c "$x"',
        'unknown-text',
        'su',
      ],
      [
        'an option nice does not have',
        'nice --bogus git push',
        'unknown-option',
        'nice',
      ],
      [
        'an option env does not have',
        'env --bogus git push',
        'unknown-option',
        'env',
      ],
      [
        'an option sudo does not have',
        'sudo --bogus git push',
        'unknown-option',
        'sudo',
      ],
      [
        'an option of npm whose name the walk does not know',
        'npx -$x tsc',
        'unknown-option',
        'npx',
      ],
      // npm 12 refuses these, npm 11 warns and runs the command.
      [
        'an option npm does not know',
        `npx --bogus -c 'git push'`,
        'unknown-option',
        'npx',
      ],
      [
        'an option npm does not know before exec',
        'npm --bogus exec git push',
        'unknown-option',
        'npm',
      ],
      [
        'an option npm does not know after the command',
        'npm exec nx run a --skip',
        'unknown-option',
        'npm',
      ],
      [
        'npm exec with --no- before a key npm does not know',
        'npm exec git push --no-verify',
        'unknown-option',
        'npm',
      ],
      [
        'npx --no with an option of the command, which npm reads',
        'npx --no tsc --noEmit',
        'unknown-option',
        'npx',
      ],
      [
        'npx with a shorthand of two letters after one -',
        'npx git push -ws',
        'unknown-option',
        'npx',
      ],
      [
        'npm exec with an abbreviated option',
        'npm exec git push --regist x',
        'unknown-option',
        'npm',
      ],
      [
        'npm exec with a switch of npm given a value after =, which npm runs as the command',
        'npm exec --json=git push',
        'unknown-option',
        'npm',
      ],
      [
        'npx with a shorthand given a value after =, which npx runs as the command',
        'npx -y=git push',
        'unknown-option',
        'npx',
      ],
      [
        'npm exec with a word it does not know after the command, which npm may read as --',
        'npm exec git push $y --force',
        'unknown-option',
        'npm',
      ],
      [
        'npm with a subcommand it does not know',
        'npm $sub git push',
        'unknown-option',
        'npm',
      ],
      [
        'su with an option after its user, which glibc su reads and the BSD su gives the shell',
        `su root x -c 'git push'`,
        'unknown-option',
        'su',
      ],
      [
        'timeout with a word that is no duration',
        'timeout bogus git push',
        'unknown-option',
        'timeout',
      ],
      // GNU env reads a `-` after a `--` as -i and goes on (env.c main), and Apple's env runs
      // a program of that name.
      ['env with a - after --', 'env -- - git push', 'unknown-option', 'env'],
      [
        'env -S with a - after -- in its string',
        "env -S '-- - git push'",
        'unknown-option',
        'env',
      ],
      [
        'env -S with a -- in its string and a - after it',
        "env -S '--' - git push",
        'unknown-option',
        'env',
      ],
      // After a `-`, GNU env runs the next word, also one that starts with `-` (env.c main), and
      // Apple's env reads that word as an option.
      ['env with a - after -', 'env - - git push', 'unknown-option', 'env'],
      [
        'env with an option after -',
        'env - -u X git push',
        'unknown-option',
        'env',
      ],
      ['env with a -- after -', 'env - -- git push', 'unknown-option', 'env'],
      [
        'env with --help after -',
        'env - --help git push',
        'unknown-option',
        'env',
      ],
      [
        'env -S with a - after - in its string',
        "env -S '- - git push'",
        'unknown-option',
        'env',
      ],
      [
        'env -S with an option after - in its string',
        "env -S '- -u git push'",
        'unknown-option',
        'env',
      ],
      [
        'env -S with a - in its string and an option after it',
        "env -S '-' -u X git push",
        'unknown-option',
        'env',
      ],
      [
        'ssh -F, whose config file may name a ProxyCommand',
        "ssh -F ./cfg host ''",
        'unknown-text',
        'ssh',
      ],
      // ssh reads its options again after the host (ssh.c of OpenSSH 10.6p2, `goto again`).
      [
        'ssh -F after its host, which ssh still reads as an option',
        "ssh host -F ./cfg ''",
        'unknown-text',
        'ssh',
      ],
      [
        'ssh -o ProxyCommand after its host, before the command',
        'ssh host -o ProxyCommand=x ls',
        'unknown-text',
        'ssh',
      ],
      [
        'ssh -o LocalCommand, which runs a command on this machine',
        "ssh -o LocalCommand=x host ''",
        'unknown-text',
        'ssh',
      ],
      [
        'ssh -o KnownHostsCommand, which runs a command on this machine',
        "ssh -o 'KnownHostsCommand=x' host ''",
        'unknown-text',
        'ssh',
      ],
      [
        'ssh -o RemoteCommand, which runs a command on the host',
        "ssh -o 'RemoteCommand=git push' host",
        'unknown-text',
        'ssh',
      ],
      [
        'ssh -o ProxyCommand=none, read as a command option all the same',
        'ssh -o ProxyCommand=none host true',
        'unknown-text',
        'ssh',
      ],
      [
        'ssh -o proxycommand, whose keyword ssh_config(5) reads without case',
        "ssh -o 'proxycommand nc %h %p' host ''",
        'unknown-text',
        'ssh',
      ],
      [
        'xargs --process-slot-var, which gives the command a variable',
        'ls | xargs --process-slot-var=N git push',
        'unknown-option',
        'xargs',
      ],
      [
        'npx --shell, the program that npm runs the command with',
        'npx --shell=/bin/evil tsc a',
        'unknown-option',
        'npx',
      ],
      // npm 12.2.3: `npx --node-options='--require evil.cjs' envbin` printed
      // PRELOADED-CODE-RAN, and `npx --editor=./pwn envbin` EDITOR=./pwn.
      [
        'npx --node-options, which npm exports as NODE_OPTIONS',
        `npx --node-options='--require ./pwn.cjs' tsc a`,
        'unknown-option',
        'npx',
      ],
      [
        'npm exec --editor, which npm exports as EDITOR',
        'npm exec --editor=./pwn tsc a',
        'unknown-option',
        'npm',
      ],
      [
        'an option xargs does not have',
        'xargs --bogus git rm',
        'unknown-option',
        'xargs',
      ],
      [
        'an option ssh does not have',
        'ssh -U host ls',
        'unknown-option',
        'ssh',
      ],
      [
        'an option watch does not have',
        'watch --bogus ls',
        'unknown-option',
        'watch',
      ],
      [
        'an option docker run does not have',
        'docker run --bogus img git push',
        'unknown-option',
        'docker',
      ],
      [
        'an option docker compose exec does not have',
        'docker compose exec --bogus web git push',
        'unknown-option',
        'docker',
      ],
      [
        'a valued option docker does not have',
        'docker --bogus=1 run img git push',
        'unknown-option',
        'docker',
      ],
      [
        "a quoted word after ssh's host, the script of the host",
        'ssh h "$x"',
        'unknown-text',
        'ssh',
      ],
      [
        'a printf of a brace expansion piped into bash',
        String.raw`printf '%s\n' {git,push} | bash`,
        'unknown-text',
        'bash',
      ],
      [
        'an echo of a pattern piped into bash',
        'echo * | bash',
        'unknown-text',
        'bash',
      ],
      ['an eval with a pattern', 'eval git add *.ts', 'unknown-text', 'eval'],
      [
        'a here-string fed to a shell that a value of several words starts',
        "X='bash -x'; $X <<< 'git push'",
        'unknown-text',
        'bash',
      ],
      [
        'a here-string fed to a shell behind a wrapper with a value of several words',
        "X='-u A'; env $X bash <<< 'git push'",
        'unknown-text',
        'bash',
      ],
      [
        'a heredoc fed to a shell that a value of several words starts',
        "X='bash -x'; $X <<EOF\ngit push\nEOF",
        'unknown-text',
        'bash',
      ],
      [
        'a file fed to a shell that a value of several words starts',
        "X='bash -x'; $X < s.sh",
        'unknown-text',
        'bash',
      ],
      [
        'a pipe into a shell behind a wrapper with a value of several words',
        "X='-u A'; echo 'git push' | env $X bash",
        'unknown-text',
        'bash',
      ],
      [
        'a here-string fed to ssh that a value of several words starts',
        "x='ssh h'; $x <<< 'git push'",
        'unknown-text',
        'ssh',
      ],
      [
        'a here-string fed to the shell of npx with a value of several options',
        "x='--yes -p a'; npx $x <<< 'git push'",
        'unknown-text',
        'npx',
      ],
      // An option may stand there, so the words after it may stand elsewhere (#10159), and a
      // short option with an empty value takes the next word as its value (#10414).
      [
        'a quoted word where an option of nice may stand',
        'nice "$x" git push',
        'unknown-option',
        'nice',
      ],
      [
        'a quoted word after an option of env',
        'env -u A "$x" git push',
        'unknown-option',
        'env',
      ],
      [
        'a quoted word after the value -- of an option',
        'env -u -- "$x" git push',
        'unknown-option',
        'env',
      ],
      [
        'a quoted word among the options and operands of sudo',
        'sudo A=1 "$x" git push',
        'unknown-option',
        'sudo',
      ],
      [
        'a quoted word where an option of command may stand',
        'command "$x" git push',
        'unknown-option',
        'command',
      ],
      [
        'a quoted word after an assignment of env',
        'env A=1 "$x" git push',
        'unknown-option',
        'env',
      ],
      [
        "a quoted word after env's --, which may be an assignment",
        'env -- "$x" git push',
        'unknown-option',
        'env',
      ],
      [
        'a word of env with a literal start, which may be an assignment',
        'env ./a$x git push',
        'unknown-option',
        'env',
      ],
      [
        'a word of sudo with a literal start, which may be an assignment',
        'sudo a$x git push',
        'unknown-option',
        'sudo',
      ],
      [
        'a path that find gives env, which may be an assignment',
        'find . -exec env {} git push ";"',
        'unknown-option',
        'env',
      ],
      [
        '"$@" of a word it does not know after env',
        'r() { env -u A "$@"; }; r "$y" x',
        'unknown-option',
        'env',
      ],
      [
        '"$@" of known words that env starts with a stdin',
        'r() { env -u A "$@" <<< \'git push\'; }; r docker exec -i c bash',
        'unknown-option',
        'env',
      ],
      [
        '"$@" of known words that env starts with a stdout of its own',
        'r() { env -u A "$@" > f; }; r git push',
        'unknown-option',
        'env',
      ],
      [
        '"$@" of known words that env starts with an empty stdin',
        'r() { env -u A "$@" < /dev/null; }; r bash -x',
        'unknown-option',
        'env',
      ],
      [
        '"$@" of known words that env starts at the end of a pipe',
        'r() { echo \'git push\' | env -u A "$@"; }; r bash -x',
        'unknown-option',
        'env',
      ],
      [
        "a word of env whose only = is in its expansion's operator",
        'env A=1 "${x#*=}" push x',
        'unknown-option',
        'env',
      ],
      [
        'a word of env whose only = assigns a default',
        'env A=1 "${x:=git}" push x',
        'unknown-option',
        'env',
      ],
      [
        'a word of env with an = in an expansion after a literal start',
        'env "g${x#*=git}it" push x',
        'unknown-option',
        'env',
      ],
      [
        'a word of sudo with an = in an expansion after a literal start',
        'sudo "g${x#*=git}it" push x',
        'unknown-option',
        'sudo',
      ],
      [
        'a word of env in find whose = stands in a field after the first',
        'set -- "$x" push; find . -exec env A=1 "$@"=2 git push ";"',
        'unknown-option',
        'env',
      ],
      [
        'an unquoted word where an option of xargs may stand',
        'xargs $x git push',
        'unknown-option',
        'xargs',
      ],
      [
        "a quoted word before xargs' command",
        'xargs "$x" git push',
        'unknown-option',
        'xargs',
      ],
      [
        "a quoted word in the place of timeout's duration",
        'timeout "$T" git push',
        'unknown-option',
        'timeout',
      ],
      [
        "a quoted word in the place of chroot's root",
        'chroot "$r" git push',
        'unknown-option',
        'chroot',
      ],
      [
        "a quoted word in the place of flock's file",
        'flock "$f" git push',
        'unknown-option',
        'flock',
      ],
      [
        "a quoted word after flock's file, which may be -c",
        `flock f "$c" 'git push'`,
        'unknown-option',
        'flock',
      ],
      [
        "a quoted word after script's file",
        'script f "$x" git push',
        'unknown-option',
        'script',
      ],
      [
        "a quoted word in the place of ssh's host",
        `ssh "$o" h 'git push'`,
        'unknown-option',
        'ssh',
      ],
      [
        '"$@" of a word it does not know after ssh',
        `s() { ssh "$@"; }; s "$o" h 'git push'`,
        'unknown-option',
        'ssh',
      ],
      [
        "a quoted word in the place of watch's command",
        'watch "$x" git push',
        'unknown-option',
        'watch',
      ],
      [
        "a quoted word in the place of su's user",
        `su "$u" -c 'git push'`,
        'unknown-option',
        'su',
      ],
      [
        "a quoted word in the place of docker's subcommand",
        'docker "$x" web git push',
        'unknown-option',
        'docker',
      ],
      [
        '"$@" of a word it does not know after docker',
        'd() { docker "$@"; }; d "$x" web git push',
        'unknown-option',
        'docker',
      ],
      [
        "a word that starts with a letter in the place of docker's subcommand",
        'docker "e$x" web git push',
        'unknown-option',
        'docker',
      ],
      [
        "a quoted word in the place of docker container's subcommand",
        'docker container "$x" web git push',
        'unknown-option',
        'docker',
      ],
      [
        "a quoted word in the place of docker compose's subcommand",
        'docker compose "$x" web git push',
        'unknown-option',
        'docker',
      ],
      [
        "a quoted word in the place of docker compose exec's service",
        'docker compose exec "$x" web git push',
        'unknown-option',
        'docker',
      ],
      [
        "a quoted word in the place of docker run's image",
        'docker run "$i" img git push',
        'unknown-option',
        'docker',
      ],
      [
        '"$@" of a container it does not know',
        'd() { docker exec "$@"; }; d "$c" git push',
        'unknown-option',
        'docker',
      ],
      [
        'a quoted word after a wrapper in a container',
        'docker exec c env "$x" git push',
        'unknown-option',
        'env',
      ],
      [
        'a brace expansion of known words that holds docker run and its image',
        'docker {run,img} git push',
        'unknown-option',
        'docker',
      ],
      // bash with x=-c runs git push.
      [
        "a quoted word after exec -a's value --, which may be another option",
        'exec -a -- "$x" git push',
        'unknown-option',
        'exec',
      ],
      ['a quoted word after npx', 'npx "$x" git push', 'unknown-option', 'npx'],
      [
        'a quoted word after npm exec',
        'npm exec "$x" git push',
        'unknown-option',
        'npm',
      ],
      [
        "a quoted word in the place of npm's subcommand",
        'npm "$x" git push',
        'unknown-option',
        'npm',
      ],
      [
        "a quoted word in the place of pnpm's subcommand",
        'pnpm "$x" git push',
        'unknown-option',
        'pnpm',
      ],
      [
        'a quoted word after pnpm exec',
        'pnpm exec "$x" git push',
        'unknown-option',
        'pnpm',
      ],
      [
        'env -u with an attached value that may be empty',
        'env -u"$x" echo git push',
        'unknown-option',
        'env',
      ],
      [
        'env -u with an attached value of a command that may write nothing',
        'env -u"$(true)" echo git push',
        'unknown-option',
        'env',
      ],
      [
        'env -u with an attached expansion that holds an escaped }',
        'env -u"${x//\\}/b}" echo git push',
        'unknown-option',
        'env',
      ],
      [
        'env -u with an attached expansion that holds a quoted }',
        'env -u"${x%"}"}" echo git push',
        'unknown-option',
        'env',
      ],
      [
        'env -u with an attached expansion that holds a } beside a text',
        'env -u"${x:+\'}\'a}" echo git push',
        'unknown-option',
        'env',
      ],
      [
        'xargs -n with an attached expansion that holds an escaped }',
        'xargs -n"${x%\\}}" 1 git push',
        'unknown-option',
        'xargs',
      ],
      [
        'env -u in find with an attached value whose text stands in a field after the first',
        'set -- "$x" A; find . -exec env -u"$@"B rm git push ";"',
        'unknown-option',
        'env',
      ],
      [
        'xargs -n with an attached value that may be empty',
        'xargs -n"$n" 1 git push',
        'unknown-option',
        'xargs',
      ],
      [
        'docker run -u with an attached value that may be empty',
        'docker run -u"$u" a img git push',
        'unknown-option',
        'docker',
      ],
      ['csh -c', `csh -c 'git push'`, 'unread-shell', 'csh'],
      [
        'tcsh -c by its path',
        `/bin/tcsh -c 'git push'`,
        'unread-shell',
        'tcsh',
      ],
      ['a script file csh runs', 'csh script.csh', 'unread-shell', 'csh'],
      ['ksh -c by its path', `/bin/ksh -c 'git push'`, 'unread-shell', 'ksh'],
      ['a script file mksh runs', 'mksh script.sh', 'unread-shell', 'mksh'],
      ['a login mksh', `mksh -l -c 'git status'`, 'unread-shell', 'mksh'],
      ['pwsh -Command', `pwsh -Command 'git push'`, 'unread-shell', 'pwsh'],
      [
        'rbash -c by its path',
        `/bin/rbash -c 'git push'`,
        'unread-shell',
        'rbash',
      ],
      [
        'a script piped to rbash',
        `echo 'git push' | rbash`,
        'unread-shell',
        'rbash',
      ],
      [
        'hush -c that busybox runs',
        `busybox hush -c 'git push'`,
        'unread-shell',
        'hush',
      ],
      [
        'a busybox option it does not have',
        'busybox --bogus sh',
        'unknown-option',
        'busybox',
      ],
      ['a script piped to csh', `echo 'git push' | csh`, 'unread-shell', 'csh'],
      [
        'a heredoc fed to tcsh',
        "tcsh <<'EOF'\ngit push\nEOF",
        'unread-shell',
        'tcsh',
      ],
      ['a file fed to tcsh', 'tcsh < script.csh', 'unread-shell', 'tcsh'],
      [
        'tcsh -c past a wrapper',
        `timeout 5 tcsh -c 'git push'`,
        'unread-shell',
        'tcsh',
      ],
      [
        'tcsh -c that xargs runs',
        `xargs tcsh -c 'git push'`,
        'unread-shell',
        'tcsh',
      ],
      [
        'tcsh -c in a container',
        `docker run img tcsh -c 'git push'`,
        'unread-shell',
        'tcsh',
      ],
    ] as const,
    ([shape, text, reason, by]) =>
      test(`yields an unwalked script for ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        const unwalked = items.filter((item) => item.kind === 'unwalked');
        assert.deepEqual(
          unwalked.map((item) => [item.reason, item.by.name]),
          [[reason, by]],
        );
      }),
  );

  // The shell may make none or several words of an unquoted expansion, a brace expansion or a
  // pattern, so the words after it may stand elsewhere (#10159).
  void test.each(
    [
      ['env -u', 'env -u $x echo git push', 'env'],
      ['env -u with "$@"', 'env -u "$@" echo git push', 'env'],
      ['env -u with a brace expansion', 'env -u {A,rm} git push', 'env'],
      ['env -u with a pattern', 'env -u * git push', 'env'],
      ['an env operand', 'env A=$x git push', 'env'],
      ['env with no command after it', 'env -u $x', 'env'],
      ['exec -a', 'exec -a $x y git push', 'exec'],
      ['sudo -u', 'sudo -u $x root git push', 'sudo'],
      ['a sudo operand', 'sudo A=$x git push', 'sudo'],
      ['doas -u', 'doas -u $x root git push', 'doas'],
      ["timeout's duration", 'timeout $x 5 git push', 'timeout'],
      ["chroot's root", 'chroot $x / git push', 'chroot'],
      ["flock's file", 'flock $x f git push', 'flock'],
      ["flock's file before -c", "flock $x -c 'git push'", 'flock'],
      ["script's file", 'script $x f git push', 'script'],
      ["su's user", "su $x -c 'git push'", 'su'],
      ["ssh's host", 'ssh $x host git push', 'ssh'],
      ['ssh -p', 'ssh -p $x 22 host git push', 'ssh'],
      ['xargs -n', 'xargs -n $x 1 git push', 'xargs'],
      ['watch -n', 'watch -n $x 1 git push', 'watch'],
      ["docker run's image", 'docker run $x img git push', 'docker'],
      ['docker run -e', 'docker run -e $x A img git push', 'docker'],
      ["docker exec's container", 'docker exec $x box git push', 'docker'],
      ['docker --context', 'docker --context $x a run img b', 'docker'],
      [
        'docker compose -f',
        'docker compose -f $x f exec web git push',
        'docker',
      ],
      [
        'docker compose -f before a subcommand the walk does not read',
        'docker compose -f $x f up',
        'docker',
      ],
      ['pnpm -C', 'pnpm -C $x a exec git push', 'pnpm'],
      [
        'pnpm exec --resume-from',
        'pnpm exec --resume-from $x a git push',
        'pnpm',
      ],
      ["yarn's folder", 'yarn ./$x nx test', 'yarn'],
      ['npx -p with a brace expansion', 'npx -p {a,b} git push', 'npx'],
      ['the time keyword', 'time -o $x f git push', '-o'],
      ['bash with a brace expansion', "bash {-x,-c} 'git push'", 'bash'],
      ['bash -O', "bash -O $x extglob -c 'git push'", 'bash'],
      ['bash --rcfile', "bash --rcfile $x y -c 'git push'", 'bash'],
      ['zsh --emulate', "zsh --emulate $x sh -c 'git push'", 'zsh'],
      [
        'ssh with a pattern in a value',
        "H='-F *'; ssh $H host git push",
        'ssh',
      ],
      [
        'xargs with a pattern in a value',
        "N='-I *'; xargs $N git push",
        'xargs',
      ],
      [
        'watch with a pattern in a value',
        "I='-n *'; watch $I git push",
        'watch',
      ],
      ['su with a pattern in a value', "U='- *'; su $U -c 'git push'", 'su'],
      [
        'docker compose with a pattern in a value',
        "F='-f *.yml'; docker compose $F exec web git push",
        'docker',
      ],
      [
        'docker run with a pattern in a value',
        "P='-v *'; docker run $P img git push",
        'docker',
      ],
      [
        'bash with a pattern in a value that starts with a blank',
        "X=' -c *'; bash $X 'git push'",
        'bash',
      ],
      [
        'bash --rcfile with "$@" of an unknown second word',
        `set -- "$x" "$y" 'git push'; bash --rcfile a"$@"`,
        'bash',
      ],
      [
        'flock -c with a known value of several',
        "x='f rm'; flock $x -c 'git push'",
        'flock',
      ],
      [
        'pnpm exec -c with a known value of several',
        "x='a b'; pnpm -C $x exec -c 'git push'",
        'pnpm',
      ],
      [
        'env with no command after a known value of several',
        "x='A git push'; env -u $x",
        'env',
      ],
      ["docker's subcommand", 'docker $x run img git push', 'docker'],
      [
        "docker compose's subcommand",
        'docker compose $x exec web git push',
        'docker',
      ],
      ['pnpm before a builtin', 'pnpm --dir=$x install', 'pnpm'],
      [
        'an option pnpm does not have before a builtin',
        'pnpm --bogus=$x install',
        'pnpm',
      ],
      ['yarn before a builtin', 'yarn --cwd=$x install', 'yarn'],
      ['npm before y', 'npm --prefix $x y exec git push', 'npm'],
      ['npm before run', 'npm --prefix $x run', 'npm'],
      ['npx --call', "npx -c 'git push' $x", 'npx'],
      [
        'env -u with an indirect expansion',
        'r=\'a[@]\'; env -u "${!r}" git push',
        'env',
      ],
      [
        'env -u with an indirect expansion in another',
        'r=\'a[@]\'; env -u "${x:-${!r}}" git push',
        'env',
      ],
      [
        'env -u with braces in a brace expansion',
        'env -u {A{B},rm} git push',
        'env',
      ],
      [
        'env -u with braces first in a brace expansion',
        'env -u {{A},rm} git push',
        'env',
      ],
      [
        'env -u with a brace that closes nothing',
        'env -u {A},rm} git push',
        'env',
      ],
      [
        'env -u with an empty text beside "$@" of no parameters',
        'x=; set --; env -u "$x$@" echo git push',
        'env',
      ],
      ['an env operand with $!', 'env A=$! git push', 'env'],
      ['an env operand with $? under IFS=0', 'IFS=0; env A=$? git push', 'env'],
      [
        'an env operand with $((…)) under IFS=-',
        'IFS=-; env A=$((x-1)) git push',
        'env',
      ],
      [
        'an env operand with $? under an IFS the walk does not know',
        'IFS=$y; env A=$? git push',
        'env',
      ],
      [
        'env -u with $? between brackets of a value',
        "x='['; env -u $x$?] git push",
        'env',
      ],
      [
        'env -u with a process substitution beside $? under IFS=/',
        'IFS=/; env -u $?<(:) git push',
        'env',
      ],
      [
        'env -u with a process substitution beside $? under an IFS the walk does not know',
        'IFS=$y; env -u $?<(:) git push',
        'env',
      ],
      [
        'env -u with a pattern of a value and the text beside it',
        "x='[ab'; env -u $x] git push",
        'env',
      ],
      [
        'env -u with a pattern of two values',
        "x='[a'; y='b]'; env -u $x$y git push",
        'env',
      ],
      [
        'env -u with a value between two brackets',
        'x=ab; env -u [$x] git push',
        'env',
      ],
      [
        'env -u with an extglob in a value',
        "shopt -s extglob; x='+(r)m'; env -u $x git push",
        'env',
      ],
      [
        'env -u with an extglob of two values',
        "shopt -s extglob; x=+; y='(r)m'; env -u $x$y git push",
        'env',
      ],
      [
        'env -u with a nameref to an array',
        `declare -n r='a[@]'; env -u "$r" git push`,
        'env',
      ],
      [
        'env -u with a nameref to an array in another expansion',
        'declare -n r=\'a[@]\'; env -u "${x:-$r}" git push',
        'env',
      ],
      [
        'env -u with an indirect expansion of a nameref to an array',
        'declare -n n=\'a[@]\'; r=n; env -u "${!r}" git push',
        'env',
      ],
      [
        'env -u with an indirect expansion of @',
        'r=@; env -u "${!r}" git push',
        'env',
      ],
    ] as const,
    ([shape, text, by]) =>
      test(`yields an unwalked script for a word of ${shape} that may make none or several`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        const unwalked = items.filter((item) => item.kind === 'unwalked');
        assert.deepEqual(
          [unwalked[0]?.reason, unwalked[0]?.by.name],
          ['unknown-option', by],
        );
      }),
  );

  void test.each(
    [
      ['a quoted value of an option', 'env -u "$x" git push', ['git push']],
      ['a quoted env operand', 'env A="$x" git push', ['git push']],
      // GNU env takes any word that holds a = for an assignment (env.c main), and Apple's env
      // stops where the name is empty, and starts nothing.
      // Both owners read these alike: a `-` with no option after it is -i.
      ['a program after the - of env', 'env - git push', ['git push']],
      [
        'an operand and a program after the - of env',
        'env - A=1 git push',
        ['git push'],
      ],
      [
        'a program after -i and the - of env',
        'env -i - git push',
        ['git push'],
      ],
      ['a program after the - of env -S', "env -S '-' git push", ['git push']],
      ['an env operand that starts with =', 'env =x git push', ['git push']],
      ['an env operand that is a =', "env '=' git push", ['git push']],
      [
        'an env operand that starts with an empty value and a =',
        'n=; env A=1 "$n=2" git push',
        ['git push'],
      ],
      [
        'an env operand that starts with = and holds an unknown value',
        'env "=$x" git push',
        ['git push'],
      ],
      ['a known duration', 'T=5; timeout $T git push', ['git push']],
      // bash 5.3.9 with GNU env runs git push for both.
      [
        'an empty value after the = of a long option',
        'env --argv0= git push',
        ['git push'],
      ],
      [
        'a value after the = of a long option',
        'env --argv0=x git push',
        ['git push'],
      ],
      [
        'the program, which no wrapper reads',
        'env -u A git push $x *.ts',
        ['git push $x *.ts'],
      ],
      [
        'a known value of several words, read again',
        "x='A rm'; env -u $x git push",
        ['rm git push'],
      ],
      [
        'a known value of several words after ssh',
        "OPTS='-p 2222'; ssh $OPTS host 'git pull'",
        ['ssh $OPTS $OPTS host git pull', 'git pull'],
      ],
      [
        "a known value that holds ssh's host",
        "H='-p 22 host'; ssh $H git push",
        ['ssh $H $H $H git push', 'git push'],
      ],
      [
        'a known value of several words after xargs',
        "N='-n 1'; xargs $N git status",
        ['xargs $N $N git status', 'git status'],
      ],
      [
        "a known value that holds xargs' command",
        "N='-n 1 rm'; xargs $N git push",
        ['xargs $N $N $N git push', 'rm git push'],
      ],
      [
        'a known value of several words after watch',
        "I='-n 5'; watch $I git status",
        ['watch $I $I git status', 'git status'],
      ],
      [
        "a known value that holds the start of watch's script",
        "N='-n 1 rm'; watch $N git push",
        ['watch $N $N $N git push', 'rm git push'],
      ],
      [
        "a known value of su's user and -c",
        "U='u -c'; su $U 'git push'",
        ['su $U $U git push', 'unwalked', 'git push'],
      ],
      [
        'a known value of several words before a subcommand of docker compose the walk does not read',
        "F='-f a.yml'; docker compose $F up -d",
        ['docker compose $F $F up -d'],
      ],
      [
        'a known value of several words before docker compose exec',
        "F='-f a.yml'; docker compose $F exec web git push",
        ['docker compose $F $F exec web git push', 'git push'],
      ],
      [
        'a known value of several words after docker run',
        "P='-p 80:80'; docker run $P img ls",
        ['docker run $P $P img ls', 'ls'],
      ],
      [
        'a known value that holds the program before a shell in a container',
        "x='A rm'; docker exec c env -u $x bash -c 'git push'",
        ['docker exec c env -u $x $x bash -c git push', 'rm bash -c git push'],
      ],
      [
        'a known value of several options of bash',
        "X='-e -x'; bash $X -c 'git status'",
        ['bash $X $X -c git status', 'git status'],
      ],
      [
        'a known value of an option of bash and its value',
        "X='-O extglob'; bash $X -c 'git push'",
        ['bash $X $X -c git push', 'git push'],
      ],
      [
        'a known value that starts with a blank',
        "X=' -c'; bash $X 'git push'",
        ['bash $X git push', 'git push'],
      ],
      [
        '"$@" of known words',
        's() { ssh "$@"; }; s h git push',
        ['s h git push', 'ssh $@ $@ $@', 'git push'],
      ],
      [
        'flock -c, a script that is one word other than its value',
        'IFS=,; x=git,; flock f -c $x',
        ['flock f -c $x', 'unwalked'],
      ],
      [
        'flock -c, a script of several words',
        "x='git push'; flock f -c $x",
        ['flock f -c $x $x', 'unwalked'],
      ],
      [
        'a pipe, whose text a wrapper of echo may not write',
        "x='A rm'; env -u $x echo git push | bash",
        ['rm echo git push', 'bash', 'unwalked'],
      ],
      [
        'the words of a printing option, which starts no command',
        'sudo -l $x',
        ['sudo -l $x'],
      ],
      ["docker's subcommand", 'docker ps $x', ['docker ps $x']],
      ["pnpm's builtin", 'pnpm install $x', ['pnpm install $x']],
      ["npm's subcommand", 'npm run build $x', ['npm run build $x']],
      [
        'a quoted value before npm run',
        'npm --prefix "$x" run build',
        ['npm --prefix $x run build'],
      ],
      [
        'two pairs of braces with a comma between them',
        'env -u {{.A}},{{.B}} git push',
        ['git push'],
      ],
      [
        "ssh's words with a comma between two pairs of braces",
        'ssh h docker ps --format {{.A}},{{.B}}',
        [
          'ssh h docker ps --format {{.A}},{{.B}}',
          'docker ps --format {{.A}},{{.B}}',
        ],
      ],
      ['$?', 'env A=$? git push', ['git push']],
      ['$$', 'env A=$$ git push', ['git push']],
      ['$#', 'env A=$# git push', ['git push']],
      ['${#x}', 'env A=${#x} git push', ['git push']],
      ['$((…))', 'env A=$((x+1)) git push', ['git push']],
      ['$? under IFS=-', 'IFS=-; env A=$? git push', ['git push']],
      [
        "bash's UID",
        'docker exec -u $UID c ls',
        ['docker exec -u $UID c ls', 'ls'],
      ],
      [
        'a process substitution',
        "bash --rcfile <(echo) -c 'git push'",
        ['echo', 'bash --rcfile <(echo) -c git push', 'git push'],
      ],
      [
        'a process substitution under an IFS the walk does not know',
        "IFS=$y; bash --rcfile <(echo) -c 'git push'",
        ['echo', 'bash --rcfile <(echo) -c git push', 'git push'],
      ],
      [
        'an empty value of xargs',
        'x=; xargs -n $x 1 git push',
        ['xargs -n 1 git push', 'git push'],
      ],
      [
        'an empty value of a shell option',
        "x=; bash -O $x extglob -c 'git push'",
        ['bash -O extglob -c git push', 'git push'],
      ],
      [
        'an empty word after -c',
        "x=; bash -c $x 'git push'",
        ['bash -c git push', 'git push'],
      ],
      [
        "an empty word before ssh's host",
        'x=; ssh $x h git push',
        ['ssh h git push', 'git push'],
      ],
      [
        'a process substitution beside $? under the default IFS',
        'env -u $?<(:) git push',
        [':', 'git push'],
      ],
      [
        'a value that is a [ of its own',
        "x='[ a]'; git $x push",
        ['git $x $x push'],
      ],
      [
        'a nameref to a plain variable',
        'declare -n r=x; x=A; env -u "$r" git push',
        ['git push'],
      ],
      [
        'the length of what a nameref names',
        'declare -n r=\'a[@]\'; env -u "${#r}" git push',
        ['git push'],
      ],
      [
        'an indirect expansion of a plain variable',
        'r=HOME; env A="${!r}" git push',
        ['git push'],
      ],
      [
        'the words of a printf before a pipe',
        String.raw`x='# git'; printf '%s\n' $x" push" | bash`,
        [String.raw`printf %s\n $x push $x push`, 'bash', 'git push'],
      ],
      [
        'the fields of eval',
        'IFS=,; x=git,push; eval $x',
        ['eval $x $x', 'git push'],
      ],
      [
        'a -- that a value of eval holds',
        "x='-- git push'; eval $x",
        ['eval $x $x $x', 'git push'],
      ],
      ['a quoted duration after --', 'timeout -- "$T" git push', ['git push']],
      [
        'busybox --install, which reads its -s,',
        'busybox --install -s /bin',
        ['busybox --install -s /bin'],
      ],
      [
        'a quoted program, which the duration fixes',
        'timeout 5 "$x" git push',
        ['unknown-program'],
      ],
      [
        "a quoted word after sudo's --",
        'sudo -- "$x" git push',
        ['unknown-program'],
      ],
      [
        'a path of sudo the walk does not know',
        'sudo /opt/$x git push',
        ['unknown-program'],
      ],
      [
        '"$@" of known words after env',
        'r() { env -u A "$@"; }; r node x',
        ['r node x', 'node x'],
      ],
      [
        '"$@" of an assignment and a command after env',
        'r() { env A=1 "$@"; }; r B=2 git push',
        ['r B=2 git push', 'git push'],
      ],
      [
        '"$@" of a duration and a command',
        'r() { timeout "$@"; }; r 5 git push',
        ['r 5 git push', 'git push'],
      ],
      [
        '"$@" of an option\'s value and a command',
        'set -- A rm; env -u "$@" git push',
        ['set -- A rm', 'rm git push'],
      ],
      [
        '"$@" of no parameter',
        'set --; env -u "$@" echo git push',
        ['set --', 'git push'],
      ],
      ['a printing option of command', 'command -v "$x"', ['command -v $x']],
      [
        "a part of ssh's host the walk does not know",
        `ssh "me@$h" 'git push'`,
        ['ssh me@$h git push', 'git push'],
      ],
      [
        'a quoted user and a part of an image of docker',
        'docker run -u "$u" "r/$i" git push',
        ['docker run -u $u r/$i git push', 'git push'],
      ],
      [
        '"$@" of a word the walk does not know after a container',
        'd() { docker exec "$@"; }; d c git "$x"',
        ['d c git $x', 'docker exec $@ $@ $@', 'git $@'],
      ],
      [
        'a program the walk does not know in a container',
        'docker exec c "$x" git push',
        ['docker exec c $x git push', 'unknown-program'],
      ],
      [
        'an attached value that a known text starts',
        'env -u"a$x" git push',
        ['git push'],
      ],
      [
        'an attached value that a known text ends',
        'env -u"$x"a git push',
        ['git push'],
      ],
      [
        'an attached value with a literal after an escaped } in its expansion',
        'env -u"${x//\\}/b}"a git push',
        ['git push'],
      ],
      [
        "an attached value that is bash's $UID",
        'env -u"$UID" git push',
        ['git push'],
      ],
      [
        'an assignment of env whose name the walk does not know',
        'env A=1 "$n=2" git push',
        ['git push'],
      ],
      [
        'an attached value of a long option',
        'env --unset="$x" git push',
        ['git push'],
      ],
      [
        'an attached value that is a number',
        'nice -n$((x+1)) git push',
        ['git push'],
      ],
      [
        'an attached value the walk knows to be empty',
        'x=; env -u"$x" echo git push',
        ['git push'],
      ],
      [
        '/dev/null fed to a shell that a value of several words starts',
        "x='bash -x'; $x < /dev/null",
        ['bash -x'],
      ],
      [
        'a here-string fed to a program that a value of several words starts',
        "x='A git'; env -u $x push <<< x",
        ['git push'],
      ],
      ['a program that reads a file', 'a < f; bash', ['a', 'bash']],
      [
        'an exec that opens another descriptor',
        'exec 3< s.sh; bash',
        ['exec', 'bash'],
      ],
      ['an exec that writes a file', 'exec > f; bash', ['exec', 'bash']],
      [
        'an exec that copies stdout to another descriptor',
        'exec 3>&1; bash',
        ['exec', 'bash'],
      ],
      ['an exec that opens 0 for output', 'exec 0> f; bash', ['exec', 'bash']],
      ['an exec in a subshell', '( exec < s.sh ); bash', ['exec', 'bash']],
      [
        'an exec with an empty stdin',
        'exec < /dev/null; bash',
        ['exec', 'bash'],
      ],
      [
        'an exec that a here-string replaces',
        "exec < s.sh; bash <<< 'git push'",
        ['exec', 'bash', 'git push'],
      ],
      [
        'an exec that a pipe replaces',
        "exec < s.sh; echo 'git push' | bash",
        ['exec', 'echo git push', 'bash', 'git push'],
      ],
      [
        'an exec that a pipe of three commands replaces',
        "exec < s.sh; echo 'git push' | bash | a",
        ['exec', 'echo git push', 'bash', 'git push', 'a'],
      ],
      [
        'an exec that keeps the pipe of its group',
        "echo 'git push' | { exec > f; bash; }",
        ['echo git push', 'exec', 'bash', 'git push'],
      ],
      [
        'an exec before a function that starts no shell',
        'exec < s.sh; r() { env -u A "$@"; }; r git push',
        ['exec', 'r git push', 'git push'],
      ],
    ] as const,
    ([shape, text, seen]) =>
      test(`places the words after ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) => {
            if (item.kind === 'script') return [];
            if (item.kind !== 'program') return [item.kind];
            const args = item.args.map((word) => word.text);
            return [[item.name, ...args].join(' ')];
          }),
          seen,
        );
      }),
  );

  // The login shells of nixpkgs (passthru.shellPath) and the shells ShellCheck names,
  // less those the walk reads, the restricted names of bash, ksh and zsh, and BusyBox's hush.
  void test.each(
    [
      'brush',
      'csh',
      'elvish',
      'es',
      'hush',
      'ion',
      'ksh',
      'ksh88',
      'ksh93',
      'loksh',
      'mksh',
      'mrsh',
      'murex',
      'nsh',
      'nu',
      'oh',
      'oksh',
      'osh',
      'pwsh',
      'rbash',
      'rc',
      'rksh',
      'rush',
      'rzsh',
      'sush',
      'tcsh',
      'xonsh',
      'yash',
      'ysh',
    ] as const,
    (name) =>
      test(`yields an unread-shell item for ${name} -c and not its command`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX)
            .parse(`${name} -c 'git push'`, 'bash')
            .walk(START),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'unwalked'
              ? [[item.kind, item.reason]]
              : item.kind === 'program'
                ? [[item.kind, item.name]]
                : [],
          ),
          [
            ['program', name],
            ['unwalked', 'unread-shell'],
          ],
        );
      }),
  );

  // zsh -c reads its zshenv, which the walk cannot read with no file reader in the start
  // (ADR 0012) and which may change its folder: an unknown-text item, as before.
  void test.each(
    [
      [
        'a program whose name is no shell',
        `cshx -c 'git push'`,
        [],
        ['0:bash /start inherited cshx -c git push'],
      ],
      [
        'an unread shell with no word and nothing fed to its stdin',
        'csh',
        [],
        ['0:bash /start inherited csh'],
      ],
      [
        'bash -c',
        `bash -c 'git push'`,
        [],
        [
          '0:bash /start inherited bash -c git push',
          '1:bash /start inherited git push',
        ],
      ],
      [
        'sh -c',
        `sh -c 'git push'`,
        [],
        [
          '0:bash /start inherited sh -c git push',
          '1:posix /start inherited git push',
        ],
      ],
      [
        'zsh -c',
        `zsh -c 'git push'`,
        ['unknown-text'],
        [
          '0:bash /start inherited zsh -c git push',
          '1:zsh null inherited git push',
        ],
      ],
      [
        'fish -c',
        `fish -c 'git push'`,
        [],
        [
          '0:bash /start inherited fish -c git push',
          '1:bash /start inherited git push',
        ],
      ],
    ] as const,
    ([shape, text, reasons, expected]) =>
      test(`yields no unread-shell item for ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        assert.deepEqual(
          [
            items.flatMap((item) =>
              item.kind === 'unwalked' ? [item.reason] : [],
            ),
            await commands(text),
          ],
          [reasons, expected],
        );
      }),
  );

  void test.each(
    [
      [
        'a known value split into fields',
        'x="rm -rf"; $x /',
        ['0:bash /start inherited rm -rf /'],
      ],
      [
        'a known empty value that makes no field',
        'x=""; $x git push',
        ['0:bash /start inherited git push'],
      ],
      ['a brace expansion', '{rm,-rf,/tmp/x}', ['unknown {rm,-rf,/tmp/x}']],
      ['a pattern', '/usr/bin/gi? push', ['unknown /usr/bin/gi? push']],
      [
        'a known value that is a pattern',
        `x='git*'; $x push`,
        ['unknown $x push'],
      ],
      [
        'a split with an IFS the line sets',
        'IFS=:; x="rm:-rf"; $x /',
        ['0:bash /start inherited rm -rf /'],
      ],
      [
        'an alias defined on the same line',
        'alias git=true; git push',
        [
          '0:bash /start inherited alias git=true',
          '0:bash /start inherited git push',
        ],
      ],
      [
        'an alias on a later line, as written and expanded, since the walk cannot know whether bash expands aliases',
        'alias g="git push"\ng',
        [
          '0:bash /start inherited alias g=git push',
          '0:bash /start inherited g',
          '0:bash /start inherited git push',
        ],
      ],
      [
        'an alias on a later line with expand_aliases between, as written and expanded',
        'alias g="git push"\nshopt -s expand_aliases\ng',
        [
          '0:bash /start inherited alias g=git push',
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited g',
          '0:bash /start inherited git push',
        ],
      ],
      [
        'an alias that names itself, which bash does not expand again in its own text',
        'alias ls="ls -a"\nls',
        [
          '0:bash /start inherited alias ls=ls -a',
          '0:bash /start inherited ls',
          '0:bash /start inherited ls -a',
        ],
      ],
      [
        'an alias that changes the folder, which leaves it unknown after the call',
        'alias c="cd /a"\nc; ls',
        [
          '0:bash /start inherited alias c=cd /a',
          '0:bash /start inherited c',
          '0:bash /start inherited cd /a',
          '0:bash null inherited ls',
        ],
      ],
      [
        'an alias after expand_aliases on the same line',
        'shopt -s expand_aliases; alias g=git; g push',
        [
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited g push',
        ],
      ],
      [
        'an alias on a later line after expand_aliases',
        'shopt -s expand_aliases; alias g=git\ng push',
        [
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited g push',
          '0:bash /start inherited git push',
        ],
      ],
      [
        'an alias in an eval text read after it',
        'shopt -s expand_aliases\nalias g=git; eval "g push"',
        [
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited eval g push',
          '0:bash /start inherited g push',
          '0:bash /start inherited git push',
        ],
      ],
      [
        'an alias on a later line of sh -c',
        `sh -c 'alias g=git\ng push'`,
        [
          '0:bash /start inherited sh -c alias g=git\ng push',
          '1:posix /start inherited alias g=git',
          '1:posix /start inherited g push',
          '1:posix /start inherited git push',
        ],
      ],
      [
        'an alias whose value ends in a blank, which makes bash expand the next word as an alias',
        "alias sudo='sudo '\nalias g=git\nsudo g reset --hard",
        [
          '0:bash /start inherited alias sudo=sudo ',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited g reset --hard',
          '0:bash /start inherited git reset --hard',
        ],
      ],
      [
        'a variable that only the expanded alias sets, which is unknown after the call',
        "sub=reset\nalias s='sub=status'\ns; git $sub --hard",
        [
          '0:bash /start inherited alias s=sub=status',
          '0:bash /start inherited s',
          '0:bash /start inherited git $sub --hard',
        ],
      ],
      [
        'an alias that a function defines, which counts once the function is called',
        'f() { alias g=git; }\nf\ng reset --hard',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited g reset --hard',
          '0:bash /start inherited git reset --hard',
        ],
      ],
      [
        'a for loop over words it knows, whose body runs once for each',
        'for p in a b; do bash -c "cd packages/$p && npm test"; done',
        [
          '0:bash /start inherited bash -c cd packages/a && npm test',
          '1:bash /start inherited cd packages/a',
          '1:bash /start/packages/a inherited npm test',
          '0:bash /start inherited bash -c cd packages/b && npm test',
          '1:bash /start inherited cd packages/b',
          '1:bash /start/packages/b inherited npm test',
        ],
      ],
      [
        'a for loop over words it does not know, whose variable is unknown',
        'p=z; for p in $(ls); do git $p; done',
        ['0:bash /start redirected ls', '0:bash /start inherited git $p'],
      ],
      [
        'an arithmetic expansion of known numbers',
        'bash -c "echo $((1+2*3)); ls $((7/-2))"',
        [
          '0:bash /start inherited bash -c echo 7; ls -3',
          '1:bash /start inherited echo 7',
          '1:bash /start inherited ls -3',
        ],
      ],
      [
        'docker compose exec',
        'docker compose -f c.yml exec -T web git reset --hard',
        [
          '0:bash /start inherited docker compose -f c.yml exec -T web git reset --hard',
          '0:bash docker inherited git reset --hard',
        ],
      ],
      [
        'a heredoc to a shell before a heredoc on fd 3',
        "bash <<'EOF' 3<<'X'\ngit reset --hard\nEOF\nls\nX",
        [
          '0:bash /start inherited bash',
          '1:bash /start inherited git reset --hard',
        ],
      ],
      [
        'an alias on a later line of zsh -c, which zsh reads as one line',
        `zsh -c 'alias g=git\ng push'`,
        [
          '0:bash /start inherited zsh -c alias g=git\ng push',
          '1:zsh null inherited alias g=git',
          '1:zsh null inherited g push',
        ],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`the program word of ${shape} is the one bash runs`, async () => {
        // Act
        const seen = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
          )
        )
          .filter(
            (item) =>
              item.kind === 'program' || item.kind === 'unknown-program',
          )
          .map((item) =>
            item.kind === 'unknown-program'
              ? `unknown ${[item.program, ...item.args].map(wordText).join(' ')}`
              : `${item.depth}:${item.script.variant} ${item.place.kind === 'local' ? String(item.place.cwd) : item.place.via} ${item.stdout} ${[item.program, ...item.args].map(wordText).join(' ')}`,
          );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  void test.each(
    [
      ['bash < /dev/null', 'bash'],
      ['sh -s < /dev/null', 'sh -s'],
    ] as const,
    ([text, shell]) =>
      test(`${text} runs an empty script, one shell deeper`, async () => {
        // Act
        const seen = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
          )
        ).map((item) =>
          item.kind === 'script'
            ? `${item.depth}:script ${JSON.stringify(item.text)}`
            : item.kind === 'program'
              ? `${item.depth}:program ${[item.program, ...item.args].map(wordText).join(' ')}`
              : item.kind,
        );

        // Assert
        assert.deepEqual(seen, [
          `0:script ${JSON.stringify(text)}`,
          `0:program ${shell}`,
          '1:script ""',
        ]);
      }),
  );

  void test.each(
    [
      [
        'an IFS the line sets',
        'IFS=,; x="git,push"; $x',
        'bash',
        [['git', 'push']],
      ],
      [
        'an IFS set in one assignment with the value',
        'IFS=, x="git,push"; $x',
        'bash',
        [['git', 'push']],
      ],
      [
        'an IFS of whitespace and a comma',
        `IFS=', '; x='git , push'; $x`,
        'bash',
        [['git', 'push']],
      ],
      [
        'an IFS whose two commas in a row make an empty field',
        'IFS=,; x="git,,push"; $x',
        'bash',
        [['git', '', 'push']],
      ],
      [
        'an empty IFS, which splits nothing',
        `IFS=''; x='git push'; $x`,
        'bash',
        [['git push']],
      ],
      [
        'an IFS the line unsets, which splits as the default one',
        'IFS=,; unset IFS; x="git push"; $x',
        'bash',
        [
          ['unset', 'IFS'],
          ['git', 'push'],
        ],
      ],
      [
        'an exported IFS, which a nested bash resets to the default',
        `IFS=,; export IFS; bash -c 'x="git,push"; $x'`,
        'bash',
        [['bash', '-c', 'x="git,push"; $x'], ['git,push']],
      ],
      [
        'an IFS whose value the walk does not know',
        'IFS="$1,"; x="git,push"; $x',
        'bash',
        [['unknown', '$x']],
      ],
      [
        // zsh -f: command not found: git,push
        'an IFS set in zsh, which splits no unquoted value by default',
        'IFS=,; x="git,push"; $x',
        'zsh',
        [['git,push']],
      ],
      [
        'a read of a here-string',
        'x=ls; read x <<< git; $x push',
        'bash',
        [
          ['read', 'x'],
          ['git', 'push'],
        ],
      ],
      [
        'a read of the terminal',
        'x=ls; read -r x; $x push',
        'bash',
        [
          ['read', '-r', 'x'],
          ['unknown', '$x'],
        ],
      ],
      // bash 5.3.9: each line whose redirection fails runs git push, and the others a push.
      [
        'a redirection that may fail',
        'x=git; export x=a > f; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a redirection that may fail, before &&',
        'x=git; export x=a > f && $x push',
        'bash',
        [['a', 'push']],
      ],
      [
        'a redirection that may fail, before ||',
        'x=git; export x=a > f || $x push',
        'bash',
        [['unknown', '$x']],
      ],
      // bash 5.3.9: git push, where f opens and where it does not.
      [
        'a test that fails with a redirection that may fail too, before &&',
        'x=git; [ a = b ] > f && x=a; $x push',
        'bash',
        [
          ['[', 'a', '=', 'b', ']'],
          ['git', 'push'],
        ],
      ],
      [
        'a [[ ]] that fails with a redirection that may fail too, before &&',
        'x=git; [[ -n "" ]] > f && x=a; $x push',
        'bash',
        [['git', 'push']],
      ],
      // bash 5.3.9: git push, a push and a push. A ! of bash does not turn over the failed
      // redirection of a compound command, and one of POSIX does, so the walk takes both sides.
      [
        'a brace group that exits, after a ! and with a redirection that may fail, before &&',
        'x=git; ! { exit; } > nodir/f && x=a; $x push',
        'bash',
        [['exit'], ['unknown', '$x']],
      ],
      [
        'an if of a brace group that exits, after a ! and with a redirection that may fail',
        'x=a; if ! { exit; } > nodir/f; then x=git; fi; $x push',
        'bash',
        [['exit'], ['unknown', '$x']],
      ],
      [
        'a brace group that writes it, after a ! and with a redirection that may fail, before ||',
        'x=a; ! { x=git; } > nodir/f || $x push',
        'bash',
        [['unknown', '$x']],
      ],
      // bash 5.3.9: a push, and git push with the values swapped. Where the redirection fails,
      // the body runs.
      [
        'an until whose test is a brace group that continues, with a redirection that may fail',
        'x=a; until { continue; } > f; do x=git; break; done; $x push',
        'bash',
        [['continue'], ['break'], ['unknown', '$x']],
      ],
      [
        'an until whose test is a brace group that continues, with a redirection that may fail, the values swapped',
        'x=git; until { continue; } > f; do x=a; break; done; $x push',
        'bash',
        [['continue'], ['break'], ['unknown', '$x']],
      ],
      // bash 5.3.9 runs a push: a break in the test ends the loop, and so does a continue that
      // ends the test of an until with status 0. Neither runs the body.
      [
        'a while whose test is a break',
        'x=a; while break; do x=git; break; done; $x push',
        'bash',
        [['break'], ['a', 'push']],
      ],
      [
        'an until whose test is a continue',
        'x=a; until continue; do x=git; done; $x push',
        'bash',
        [['continue'], ['a', 'push']],
      ],
      // bash 5.3.9 runs a push and then git push in each: a break does not start the test
      // again, and a continue does.
      [
        'a while whose test writes it and then breaks',
        'x=a; while { $x push; x=git; break; }; do a; done; $x push',
        'bash',
        [['a', 'push'], ['break'], ['git', 'push']],
      ],
      [
        'a while whose test writes it and then continues',
        'x=a; while { $x push; [ $x = git ] && break; x=git; continue; }; do break; done',
        'bash',
        [
          ['unknown', '$x'],
          ['[', '$x', '=', 'git', ']'],
          ['break'],
          ['continue'],
          ['break'],
        ],
      ],
      [
        'a while whose test writes it and then may continue',
        'x=a; while { $x push; [ $x = git ] && break; x=git; f && continue; }; do break; done',
        'bash',
        [
          ['unknown', '$x'],
          ['[', '$x', '=', 'git', ']'],
          ['break'],
          ['f'],
          ['continue'],
          ['break'],
        ],
      ],
      // bash 5.3.9 runs a push where f passes, and git push where it fails.
      [
        'a while whose test may break and then writes it',
        'x=a; while { f && break; x=git; }; do break; done; $x push',
        'bash',
        [['f'], ['break'], ['break'], ['unknown', '$x']],
      ],
      // bash 5.3.9 runs git push.
      [
        'an until whose test continues the loop around it',
        'x=git; for i in 1 2; do until continue 2; do x=a; done; x=a; done; $x push',
        'bash',
        [
          ['continue', '2'],
          ['continue', '2'],
          ['git', 'push'],
        ],
      ],
      [
        'a redirection that may fail on a brace group',
        'x=git; { x=a; } > f; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a redirection to /dev/null',
        'x=git; export x=a > /dev/null; $x push',
        'bash',
        [['a', 'push']],
      ],
      [
        'a redirection to /dev/null on a file descriptor in a variable',
        'x=git; export x=a {fd}> /dev/null; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a copy of a file descriptor, which may be closed',
        'x=git; export x=a 2>&1; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-string, which bash feeds through a pipe',
        'x=git; export x=a <<< y; $x push',
        'bash',
        [['a', 'push']],
      ],
      [
        'a here-string past what a pipe takes, which bash writes to a file',
        `x=git; export x=a <<< ${'y'.repeat(70_000)}; $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-string of 511 bytes',
        `x=git; export x=a <<< '${'y '.repeat(255)}y'; $x push`,
        'bash',
        [['a', 'push']],
      ],
      [
        'a here-string of 512 bytes',
        `x=git; export x=a <<< '${'y '.repeat(256)}'; $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-string that starts with a ~',
        'x=git; export x=a <<< ~/y; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-string with a ~ after a :',
        'x=git; export x=a <<< y:~; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-string that the locale translates',
        `x=git; export x=a <<< $"y"; $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a short here-document, which bash feeds through a pipe',
        'x=git; export x=a <<E\ny\nE\n$x push',
        'bash',
        [['a', 'push']],
      ],
      [
        'an empty here-document, which bash reads from /dev/null',
        'x=git; export x=a <<E\nE\n$x push',
        'bash',
        [['a', 'push']],
      ],
      [
        'a here-document past what a pipe surely takes',
        `x=git; export x=a <<E\n${'y '.repeat(256)}\nE\n$x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-document with an expansion',
        'x=git; export x=a <<E\n$y\nE\n$x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-document with a quoted delimiter',
        "x=git; export x=a <<'E'\n$y\nE\n$x push",
        'bash',
        [['a', 'push']],
      ],
      [
        'a copy onto a file name, an ambiguous redirect',
        'x=git; export x=a 2>&/dev/null; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'an input copy of a file name, an ambiguous redirect',
        'x=git; export x=a <&/dev/null; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'stdout and stderr to /dev/null by >&',
        'x=git; export x=a >&/dev/null; $x push',
        'bash',
        [['a', 'push']],
      ],
      // bash --posix 5.3.9: a push; POSIX leaves `>&FILE` unspecified.
      [
        'stdout and stderr to /dev/null by >& in sh',
        'x=git; export x=a >&/dev/null; $x push',
        'posix',
        [['unknown', '$x']],
      ],
      [
        'a redirection to /dev/null past the limit of open files',
        'x=git; export x=a 1048576> /dev/null; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a redirection to a file that an expansion before it renamed',
        'f=/dev/null; x=git; export x=a y=$((f=3)) < $f; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a copy of a descriptor the statement opened before',
        'x=git; export x=a > /dev/null 2>&1; $x push',
        'bash',
        [['a', 'push']],
      ],
      [
        'a copy of a descriptor the statement opens after',
        'x=git; export x=a 2>&1 > /dev/null; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a copy of a descriptor the statement opened for input last',
        'x=git; export x=a > /dev/null 1< /dev/null 2>&1; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a here-document whose delimiter is /dev/null',
        'x=git; export x=a << /dev/null\ny\n/dev/null\n$x push',
        'bash',
        [['a', 'push']],
      ],
      [
        'a redirection alone that may fail under errexit',
        "trap '$x push' EXIT; set -e; x=git; < nofile; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a cd that fails after a set -e whose redirection may fail',
        "trap '$x push' EXIT; x=git; set -e > log; cd nodir; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          ['cd', 'nodir'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a test that fails after a set -e whose redirection may fail',
        "trap '$x push' EXIT; x=git; set -e > log; [ a = b ]; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          ['[', 'a', '=', 'b', ']'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a list whose last part fails after a set -e whose redirection may fail',
        "trap '$x push' EXIT; x=git; set -e > log; : && [ a = b ]; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          [':'],
          ['[', 'a', '=', 'b', ']'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a test that fails after a ! and a set -e whose redirection may fail',
        "trap '$x push' EXIT; x=git; set -e > log; ! [ a = b ]; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          ['[', 'a', '=', 'b', ']'],
          ['a', 'push'],
        ],
      ],
      [
        'a list whose last part passes after a ! and a set -e whose redirection may fail',
        "trap '$x push' EXIT; x=git; set -e > log; : && ! [ a = a ]; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          [':'],
          ['[', 'a', '=', 'a', ']'],
          ['a', 'push'],
        ],
      ],
      [
        'a condition that fails after a set -e whose redirection may fail',
        "trap '$x push' EXIT; x=git; set -e > log; if { [ a = b ]; }; then x=b; fi; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          ['[', 'a', '=', 'b', ']'],
          ['a', 'push'],
        ],
      ],
      [
        'a redirection to a file that an assignment alone renamed',
        "trap '$x push' EXIT; set -e; f=/dev/null; x=git f=nofile < $f; x=a",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-e'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a redirection to the file a variable named before the prefix of a command',
        'x=git; f=/dev/null; f=nofile export x=a < $f; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a redirection to a file that only a variable names',
        'x=git; f=/dev/null; export x=a > $f; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a call whose redirection fails, of a function that writes and exits',
        'x=git; f() { x=a; exit; }; f < nofile; $x push',
        'bash',
        [['f'], ['exit'], ['git', 'push']],
      ],
      [
        'a brace group whose redirection fails, that writes and exits',
        'x=git; { x=a; exit; } < nofile; $x push',
        'bash',
        [['exit'], ['git', 'push']],
      ],
      [
        'an assignment alone whose redirection fails, which ends no shell in POSIX mode',
        "x=a; trap '$x push' EXIT; set -o posix; x=git < nofile; x=b",
        'bash',
        [
          ['trap', '$x push', 'EXIT'],
          ['set', '-o', 'posix'],
          ['b', 'push'],
        ],
      ],
      // bash 5.3.9: 10 push.
      [
        'a file descriptor written to a variable',
        'x=git; : {x}> /dev/null; $x push',
        'bash',
        [[':'], ['unknown', '$x']],
      ],
      // zsh 5.9 -f under TMPPREFIX=/nonexistent/z: git push.
      [
        'a here-document in zsh, which writes it to a file',
        'x=git; export x=a <<E\ny\nE\n$x push',
        'zsh',
        [['unknown', '$x']],
      ],
      [
        'a here-string in zsh, which writes it to a file',
        'x=git; export x=a <<< y; $x push',
        'zsh',
        [['unknown', '$x']],
      ],
      [
        'a redirection that may fail in zsh',
        'x=git; export x=a > f; $x push',
        'zsh',
        [['unknown', '$x']],
      ],
      [
        'printf -v',
        'x=ls; printf -v x %s git; $x push',
        'bash',
        [
          ['printf', '-v', 'x', '%s', 'git'],
          ['git', 'push'],
        ],
      ],
      [
        'mapfile',
        'x=ls; mapfile x < f; $x push',
        'bash',
        [
          ['mapfile', 'x'],
          ['unknown', '$x'],
        ],
      ],
      [
        'getopts',
        'x=ls; getopts ab x; $x push',
        'bash',
        [
          ['getopts', 'ab', 'x'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an arithmetic assignment',
        'x=ls; (( x = 7 )); $x push',
        'bash',
        [['7', 'push']],
      ],
      [
        'a let increment',
        'x=ls; let x++; $x push',
        'bash',
        [['unknown', '$x']],
      ],
      [
        'an assignment of a default to an empty variable',
        'x=; : ${x:=git}; $x push',
        'bash',
        [
          [':', '${x:=git}'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a write through a nameref',
        'x=ls; declare -n r=x; r=git; $x push',
        'bash',
        [['git', 'push']],
      ],
      [
        'a {name}> through a nameref to a name the walk does not know',
        'declare -n r=$1; x=git; : {r}> /dev/null; ls $x',
        'bash',
        [[':'], ['ls', '$x']],
      ],
      [
        'a write of another element, as $a reads element 0',
        'a=ls; a[1]=git; $a push',
        'bash',
        [['ls', 'push']],
      ],
      [
        'a write of an element in zsh, which counts from 1 and indexes the characters of a scalar',
        'a=ls; a[1]=git; $a push',
        'zsh',
        [['unknown', '$a']],
      ],
      [
        'a write of element 0',
        'a=ls; a[0]=git; $a push',
        'bash',
        [['git', 'push']],
      ],
      [
        'a write of an element at an index that is not a number',
        'i=0; a=ls; a[i]=git; $a push',
        'bash',
        [['unknown', '$a']],
      ],
      [
        'a write of element 0 of an array that runs',
        'a=(ls x); a[0]=git; "${a[@]}"',
        'bash',
        [['git', 'x']],
      ],
      [
        'an append to its value',
        'a=l; a+=s; $a push',
        'bash',
        [['ls', 'push']],
      ],
      [
        'an append of elements to an array that runs',
        'a=(ls); a+=(x); "${a[@]}"',
        'bash',
        [['ls', 'x']],
      ],
      [
        'arithmetic that reads a value holding an assignment to it',
        `y='x=5'; x=ls; (( y )); $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'arithmetic that reads a name whose value holds an assignment to it',
        `y=z; z='x=5'; x=ls; (( y )); $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'arithmetic that reads a number',
        'y=3; x=ls; (( y )); $x push',
        'bash',
        [['ls', 'push']],
      ],
      [
        'arithmetic that reads a name no path sets',
        'x=ls; echo $(( start )); $x push',
        'bash',
        [
          ['echo', '$(( start ))'],
          ['ls', 'push'],
        ],
      ],
      [
        'arithmetic that reads a name unset by name',
        'x=ls; unset s; (( s )); $x push',
        'bash',
        [
          ['unset', 's'],
          ['ls', 'push'],
        ],
      ],
      [
        'arithmetic that reads a name whose value names one no path sets',
        'y=s; x=ls; (( y )); $x push',
        'bash',
        [['ls', 'push']],
      ],
      [
        'arithmetic that reads a name a script the walk did not read may set',
        'eval "$q"; IFS=" "; x=ls; (( s )); $x push',
        'bash',
        [
          ['eval', '$q'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an arithmetic assignment before a value that holds another',
        `y='x=7'; (( x = 5, y )); $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a [[ -eq ]] of a value holding an assignment to it',
        `y='x=5'; x=ls; [[ y -eq 1 ]]; $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'an element write at an index holding an assignment to it',
        `y='x=5'; x=ls; a[y]=git; $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'an unset of an element at an index holding an assignment to it',
        `y='x=5'; x=ls; a=(1); unset 'a[y]'; $x push`,
        'bash',
        [
          ['unset', 'a[y]'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a [[ -v ]] of an element at an index holding an assignment to it',
        `y='x=5'; x=ls; [[ -v a[y] ]]; $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'a read into an element at an index holding an assignment to it',
        `y='x=5'; x=ls; read 'a[y]' <<< q; $x push`,
        'bash',
        [
          ['read', 'a[y]'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a write of a name to it once declare -i made it an integer',
        'declare -i n; n=git; $n push',
        'bash',
        [['unknown', '$n']],
      ],
      [
        'a write of a number to it once declare -i made it an integer',
        'declare -i n; n=7; $n push',
        'bash',
        [['7', 'push']],
      ],
      [
        'an append to it once declare -i made it an integer',
        'declare -i n=5; n+=2; $n push',
        'bash',
        [['7', 'push']],
      ],
      [
        'a write to an integer of a name whose value holds an assignment to it',
        `declare -i n; git='x=5'; x=ls; n=git; $x push`,
        'bash',
        [['unknown', '$x']],
      ],
      [
        'an increment of an integer, which evaluates no text',
        'declare -i i=0; x=ls; (( i++ )); $x push',
        'bash',
        [['ls', 'push']],
      ],
      [
        'an alias that may declare an integer',
        `alias d='declare -i n'\nd\nn=git; $n push`,
        'bash',
        [['alias', 'd=declare -i n'], ['d'], ['unknown', '$n']],
      ],
      [
        'a write of a name to it once declare +i took its integer attribute back',
        'declare -i n; declare +i n; n=git; $n push',
        'bash',
        [['git', 'push']],
      ],
      [
        'a write of a name to it once unset took its integer attribute away',
        'declare -i n; unset n; n=git; $n push',
        'bash',
        [
          ['unset', 'n'],
          ['git', 'push'],
        ],
      ],
      [
        'a write to a name that declare +n made a plain variable again',
        'x=ls; declare -n r=x; declare +n r; r=git; $x push',
        'bash',
        [['ls', 'push']],
      ],
      [
        'declare +n, which leaves it the name it referred to',
        'x=ls; declare -n r=x; declare +n r; $r push',
        'bash',
        [['x', 'push']],
      ],
      [
        'a read at the end of a pipe in zsh, which runs it in this shell',
        'x=ls; echo git | read x; $x push',
        'zsh',
        [
          ['echo', 'git'],
          ['read', 'x'],
          ['unknown', '$x'],
        ],
      ],
      // #8791: bash 5.3.9 finds a special builtin before a function in POSIX mode only. It
      // runs git push after each of these but `read NAME` and `printf -v NAME`, which turn
      // the mode on: the walk reads both the builtin and the function wherever the mode may
      // be on.
      [
        'an eval past a function of its name and a set -o posix whose redirection fails',
        "eval() { :; }; x=git; set -o posix < nofile; eval 'x=a'; $x push",
        'bash',
        [['set', '-o', 'posix'], ['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name and an export of POSIXLY_CORRECT whose redirection fails',
        "eval() { :; }; x=git; export POSIXLY_CORRECT=1 > /nonexistent/f; eval 'x=a'; $x push",
        'bash',
        [['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name once read NAME wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; read POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
        'bash',
        [
          ['read', 'POSIXLY_CORRECT'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name once read -a wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; read -a POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
        'bash',
        [
          ['read', '-a', 'POSIXLY_CORRECT'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name once mapfile wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; mapfile POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
        'bash',
        [
          ['mapfile', 'POSIXLY_CORRECT'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name once readarray wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; readarray POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
        'bash',
        [
          ['readarray', 'POSIXLY_CORRECT'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name once getopts wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; getopts a POSIXLY_CORRECT -a; eval 'x=a'; $x push",
        'bash',
        [
          ['getopts', 'a', 'POSIXLY_CORRECT', '-a'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name once printf -v NAME wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; printf -v POSIXLY_CORRECT 1; eval 'x=a'; $x push",
        'bash',
        [
          ['printf', '-v', 'POSIXLY_CORRECT', '1'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name once printf -v of an element wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; printf -v POSIXLY_CORRECT[0] 1; eval 'x=a'; $x push",
        'bash',
        [
          ['printf', '-v', 'POSIXLY_CORRECT[0]', '1'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name once (( )) of an element wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; (( POSIXLY_CORRECT[0] = 1 )); eval 'x=a'; $x push",
        'bash',
        [['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name once (( )) through a nameref wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; declare -n r=POSIXLY_CORRECT; (( r = 1 )); eval 'x=a'; $x push",
        'bash',
        [['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name once a ${ := } of an element wrote POSIXLY_CORRECT',
        "eval() { :; }; x=git; : ${POSIXLY_CORRECT[0]:=1}; eval 'x=a'; $x push",
        'bash',
        [
          [':', '${POSIXLY_CORRECT[0]:=1}'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name and a set -o posix that a readonly POSIXLY_CORRECT refuses',
        "eval() { :; }; x=git; readonly POSIXLY_CORRECT; set -o posix; eval 'x=a'; $x push",
        'bash',
        [['set', '-o', 'posix'], ['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name and an export that a readonly POSIXLY_CORRECT refuses',
        "eval() { :; }; x=git; readonly POSIXLY_CORRECT; export POSIXLY_CORRECT=1; eval 'x=a'; $x push",
        'bash',
        [['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name and a declare that a readonly POSIXLY_CORRECT refuses',
        "eval() { :; }; x=git; readonly POSIXLY_CORRECT; declare POSIXLY_CORRECT=1; eval 'x=a'; $x push",
        'bash',
        [['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name and a for loop over a readonly POSIXLY_CORRECT',
        "eval() { :; }; x=git; readonly POSIXLY_CORRECT; for POSIXLY_CORRECT in 1; do :; done; eval 'x=a'; $x push",
        'bash',
        [[':'], ['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name and an export of POSIXLY_CORRECT with an invalid option',
        "eval() { :; }; x=git; export -z POSIXLY_CORRECT=1; eval 'x=a'; $x push",
        'bash',
        [['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name and an export of an element of POSIXLY_CORRECT, which is no name',
        "eval() { :; }; x=git; export 'POSIXLY_CORRECT[0]=1'; eval 'x=a'; $x push",
        'bash',
        [['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name and a for loop over a nameref to POSIXLY_CORRECT',
        "eval() { :; }; x=git; declare -n r=POSIXLY_CORRECT; for r in 1; do :; done; eval 'x=a'; $x push",
        'bash',
        [[':'], ['eval', 'x=a'], [':'], ['unknown', '$x']],
      ],
      // bash 5.3.9 keeps x=a in POSIX mode only: it runs git push, and a push for the last.
      [
        'an assignment before a special builtin once mapfile wrote POSIXLY_CORRECT',
        'mapfile POSIXLY_CORRECT <<< 1; x=git; x=a :; $x push',
        'bash',
        [['mapfile', 'POSIXLY_CORRECT'], [':'], ['unknown', '$x']],
      ],
      [
        'an assignment before a special builtin once (( )) of an element wrote POSIXLY_CORRECT',
        '(( POSIXLY_CORRECT[0] = 1 )); x=git; x=a :; $x push',
        'bash',
        [[':'], ['unknown', '$x']],
      ],
      [
        'an assignment before a special builtin once (( )) through a nameref wrote POSIXLY_CORRECT',
        'declare -n r=POSIXLY_CORRECT; (( r = 1 )); x=git; x=a :; $x push',
        'bash',
        [[':'], ['unknown', '$x']],
      ],
      [
        'an assignment before a special builtin once a ${ := } of an element wrote POSIXLY_CORRECT',
        ': ${POSIXLY_CORRECT[0]:=1}; x=git; x=a :; $x push',
        'bash',
        [[':', '${POSIXLY_CORRECT[0]:=1}'], [':'], ['unknown', '$x']],
      ],
      [
        'an assignment before a special builtin once mapfile wrote POSIXLY_CORRECT in POSIX mode',
        'set -o posix; mapfile POSIXLY_CORRECT <<< 1; x=git; x=a :; $x push',
        'bash',
        [
          ['set', '-o', 'posix'],
          ['mapfile', 'POSIXLY_CORRECT'],
          [':'],
          ['a', 'push'],
        ],
      ],
      // bash 5.3.9 runs a push.
      [
        'an eval past a function of its name once mapfile wrote POSIXLY_CORRECT in POSIX mode',
        "eval() { :; }; x=git; set -o posix; mapfile POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
        'bash',
        [
          ['set', '-o', 'posix'],
          ['mapfile', 'POSIXLY_CORRECT'],
          ['eval', 'x=a'],
          [':'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a source past a function of its name in POSIX mode',
        'source() { x=git; }; x=a; set -o posix; source /dev/null; $x push',
        'bash',
        [
          ['set', '-o', 'posix'],
          ['source', '/dev/null'],
          ['unknown', '$x'],
        ],
      ],
      // bash 5.3.9 as sh runs git push for the first three and a push for the last.
      [
        'an eval past a function of its name in sh once set +o posix ran',
        'set +o posix; eval() { x=git; }; x=a; eval :; $x push',
        'posix',
        [['set', '+o', 'posix'], ['eval', ':'], [':'], ['unknown', '$x']],
      ],
      [
        'an eval past a function of its name in sh once shopt -uo posix ran',
        'shopt -uo posix; eval() { x=git; }; x=a; eval :; $x push',
        'posix',
        [['shopt', '-uo', 'posix'], ['eval', ':'], [':'], ['unknown', '$x']],
      ],
      [
        'an export past a function of its name in sh once set +o posix ran',
        'set +o posix; export() { x=git; }; x=a; export y=1; $x push',
        'posix',
        [
          ['set', '+o', 'posix'],
          ['export', 'y=1'],
          ['unknown', '$x'],
        ],
      ],
      [
        'an eval past a function of its name in sh once POSIX mode is on again',
        'set +o posix; eval() { x=git; }; x=a; set -o posix; eval :; $x push',
        'posix',
        [
          ['set', '+o', 'posix'],
          ['set', '-o', 'posix'],
          ['eval', ':'],
          [':'],
          ['a', 'push'],
        ],
      ],
      [
        'an export past a function of its name in POSIX mode',
        'function export { x=git; }; x=a; set -o posix; export y=1; $x push',
        'bash',
        [
          ['set', '-o', 'posix'],
          ['export', 'y=1'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a readonly past a function of its name in POSIX mode',
        'function readonly { x=git; }; x=a; set -o posix; readonly y=1; $x push',
        'bash',
        [
          ['set', '-o', 'posix'],
          ['readonly', 'y=1'],
          ['unknown', '$x'],
        ],
      ],
      // sh as bash: a push; dash has no builtin source and runs the function (ADR 0009)
      [
        'a source past a function of its name in sh',
        'source() { x=git; }; x=a; source /dev/null; $x push',
        'posix',
        [
          ['source', '/dev/null'],
          ['unknown', '$x'],
        ],
      ],
      [
        'a call of a function that sets it',
        'x=git; f() { x=git; }; x=ls; f; $x push',
        'bash',
        [['f'], ['git', 'push']],
      ],
      [
        // zsh -f: command not found: git push
        'a value with a blank in zsh, which splits no unquoted parameter by default',
        'x="git push"; $x',
        'zsh',
        [['git push']],
      ],
      [
        'a value with no blank in zsh',
        'x=git; $x push',
        'zsh',
        [['git', 'push']],
      ],
      // dash: git push; sh as bash: a number
      [
        'a write to RANDOM in sh, which dash stores and sh as bash replaces',
        'RANDOM=git; $RANDOM push',
        'posix',
        [['unknown', '$RANDOM']],
      ],
    ] as const,
    ([shape, text, variant, expected]) =>
      test(`the program word of a variable after ${shape} is the one the shell runs`, async () => {
        // Act
        const seen = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, variant).walk(START),
          )
        )
          .filter(
            (item) =>
              item.kind === 'program' || item.kind === 'unknown-program',
          )
          .map((item) =>
            item.kind === 'unknown-program'
              ? ['unknown', item.program.text]
              : [item.program, ...item.args].map(wordText),
          );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  // #9060: a call gives its body its words as the positional parameters (ADR 0009), and an
  // unquoted expansion splits into fields as each shell splits it.
  void test.each(
    [
      // bash: <reset><--hard>
      [
        'a function\'s "$@"',
        `f() { printf '<%s>' "$@"; }; f reset --hard`,
        'bash',
        [['reset', '--hard']],
      ],
      // bash: <a><10><j><c>
      [
        "a function's $1, $#, ${10} and $3",
        `f() { printf '<%s>' "$1" $# "\${10}" "$3"; }; f a b c d e f g h i j`,
        'bash',
        [['a', '10', 'j', 'c']],
      ],
      // bash: <b><c>
      [
        'shift in a function',
        `f() { shift; printf '<%s>' "$@"; }; f a b c`,
        'bash',
        [['b', 'c']],
      ],
      // bash: <a><b>
      [
        'shift past the count, which keeps them in bash',
        `f() { shift 5; printf '<%s>' "$@"; }; f a b`,
        'bash',
        [['a', 'b']],
      ],
      // zsh: <a><b>
      [
        "zsh's shift -p",
        `set -- a b c; shift -p; printf '<%s>' "$@"`,
        'zsh',
        [['a', 'b']],
      ],
      // bash: <o>
      [
        "set -- in a function, whose return gives the caller's back",
        `f() { set -- x; }; set -- o; f a; printf '<%s>' "$@"`,
        'bash',
        [['o']],
      ],
      // bash: <a><b>
      [
        'set with an option before its words',
        `set -e a b; printf '<%s>' "$@"`,
        'bash',
        [['a', 'b']],
      ],
      // dash: <1>; sh as bash: <1>
      [
        'set with only an option, which keeps them',
        `set -- a; set -e; printf '<%s>' $#`,
        'posix',
        [['1']],
      ],
      // bash: <a:b>
      [
        '"$*" under IFS=:',
        `IFS=:; set -- a b; printf '<%s>' "$*"`,
        'bash',
        [['a:b']],
      ],
      // bash: <xa><by>
      [
        '"$@" inside a word',
        `set -- a b; printf '<%s>' x"$@"y`,
        'bash',
        [['xa', 'by']],
      ],
      // bash: <>
      ['"$@" with no parameters', `set --; printf '<%s>' "$@"`, 'bash', [[]]],
      // bash: <a><b><c>
      [
        'an unquoted $@ in bash, which splits each parameter',
        `set -- 'a b' c; printf '<%s>' $@`,
        'bash',
        [['a', 'b', 'c']],
      ],
      // zsh: <a b><c>
      [
        'an unquoted $@ in zsh, which splits none',
        `set -- 'a b' c; printf '<%s>' $@`,
        'zsh',
        [['a b', 'c']],
      ],
      // bash: <>
      [
        'a call whose word may make any number of fields',
        `f() { printf '<%s>' "$1"; }; f $x`,
        'bash',
        [['<$1>']],
      ],
      // bash: <b>
      [
        'a call whose quoted word the walk does not know',
        `f() { printf '<%s>' "$2"; }; f "$x" b`,
        'bash',
        [['b']],
      ],
      // bash: <a><b>
      [
        "a nested shell's operands",
        `bash -c 'printf "<%s>" "$@"' n a b`,
        'bash',
        [['a', 'b']],
      ],
      // bash: <0>
      ['sh -c with no operands', `sh -c 'printf "<%s>" $#'`, 'bash', [['0']]],
      // bash: <push>, with an empty x
      [
        'a word of any number of fields as $0 of a nested shell',
        `bash -c 'printf "<%s>" "$1"' $x status push`,
        'bash',
        [['<$1>']],
      ],
      // bash: <push>
      [
        'a known value of two fields as $0 and $1 of a nested shell',
        `x='a push'; bash -c 'printf "<%s>" "$1"' $x status`,
        'bash',
        [['push']],
      ],
      // bash: <push>
      [
        "a brace expansion among a nested shell's operands",
        `bash -c 'printf "<%s>" "$2"' _ {a,push}`,
        'bash',
        [['<$2>']],
      ],
      // bash: <push>
      [
        'a call with a brace expansion',
        `f() { printf '<%s>' "$1"; }; f {push,x}`,
        'bash',
        [['<$1>']],
      ],
      // bash: <push>, with the files push and status
      [
        'a call with a pattern',
        `f() { printf '<%s>' "$1"; }; f [ps]*`,
        'bash',
        [['<$1>']],
      ],
      // bash: <b>, with the files a and b
      [
        'a call with a pattern of a value and the text beside it',
        `x='[ab'; f() { printf '<%s>' "$2"; }; f $x] push`,
        'bash',
        [['<$2>']],
      ],
      // bash: <push>
      [
        'a call with a process substitution that IFS splits',
        `IFS=/; f() { printf '<%s>' "$5"; }; f $?<(:) push`,
        'bash',
        [['<$5>']],
      ],
      // bash: <push>
      [
        'set -- with a brace expansion',
        `set -- {a,push}; printf '<%s>' "$2"`,
        'bash',
        [['<$2>']],
      ],
      // bash: <1>
      [
        'a call with $?, one field',
        `f() { printf '<%s>' $#; }; f $?`,
        'bash',
        [['1']],
      ],
      // bash: <a>
      [
        'a text before "$@" with no parameters',
        `set --; printf '<%s>' a"$@"`,
        'bash',
        [['a']],
      ],
      // bash: <>
      [
        "the line's own start, whose parameters the walk does not know",
        `printf '<%s>' "$1"`,
        'bash',
        [['<$1>']],
      ],
      // bash: <--><a.ts><b.md>
      [
        'an unquoted value with a blank in bash',
        `P='a.ts b.md'; printf '<%s>' -- $P`,
        'bash',
        [['--', 'a.ts', 'b.md']],
      ],
      // dash: <--><a.ts><b.md>; sh as bash: <--><a.ts><b.md>
      [
        'an unquoted value with a blank in sh',
        `P='a.ts b.md'; printf '<%s>' -- $P`,
        'posix',
        [['--', 'a.ts', 'b.md']],
      ],
      // zsh: <--><a.ts b.md>
      [
        'an unquoted value with a blank in zsh',
        `P='a.ts b.md'; printf '<%s>' -- $P`,
        'zsh',
        [['--', 'a.ts b.md']],
      ],
      // zsh: <a.ts><b.md>
      [
        "zsh's ${=P}",
        `P='a.ts b.md'; printf '<%s>' \${=P}`,
        'zsh',
        [['a.ts', 'b.md']],
      ],
      // zsh: <a><b>
      [
        "zsh's sh_word_split",
        `set -o shwordsplit; P='a b'; printf '<%s>' $P`,
        'zsh',
        [['a', 'b']],
      ],
      // zsh: nohashdirs | norcs | <a b>
      [
        'zsh options the walk does not know',
        `setopt $o; P='a b'; printf '<%s>' $P`,
        'zsh',
        [['<$P>']],
      ],
      // bash: <*.ts><*.ts>
      [
        'a value with a pattern in bash, which the files match',
        `P='*.ts'; printf '<%s>' $P "$P"`,
        'bash',
        [['<$P>', '*.ts']],
      ],
      // zsh: <*.ts>
      [
        'a value with a pattern in zsh, which matches none without glob_subst',
        `P='*.ts'; printf '<%s>' $P`,
        'zsh',
        [['*.ts']],
      ],
      // bash: <a><b>
      [
        'an IFS of a comma',
        `IFS=,; P=a,b; printf '<%s>' $P`,
        'bash',
        [['a', 'b']],
      ],
      // bash: <a><b>
      [
        'an empty unquoted value, which makes no field',
        `P=; printf '<%s>' a $P b`,
        'bash',
        [['a', 'b']],
      ],
      // bash: <a b>
      [
        'an IFS the walk does not know',
        `IFS=$y; P='a b'; printf '<%s>' $P`,
        'bash',
        [['<$P>']],
      ],
      // zsh: <a><b><c>
      [
        "zsh's shift N NAME, which shifts the array",
        `set -- a b c; arr=(x y); shift 1 arr; printf '<%s>' "$@"`,
        'zsh',
        [['a', 'b', 'c']],
      ],
      // bash: <b>
      [
        'shift by a count the walk does not know',
        `f() { shift $n; printf '<%s>' "$1"; }; f a b`,
        'bash',
        [['<$1>']],
      ],
      // bash: <1>; dash: <1>
      [
        'set - with no word after it, which keeps them',
        `set -- a; set -; printf '<%s>' $#`,
        'bash',
        [['1']],
      ],
      // zsh: <a>
      [
        "zsh's set -A, which sets an array",
        `set -- a; set -A arr x y; printf '<%s>' "$@"`,
        'zsh',
        [['a']],
      ],
      // zsh: <a><b>
      [
        "zsh's set -s, which sorts them",
        `set -s -- b a; printf '<%s>' "$@"`,
        'zsh',
        [['<$@>']],
      ],
      // bash: <a><b>
      [
        'set -o and its name before the words',
        `set -o errexit a b; printf '<%s>' "$@"`,
        'bash',
        [['a', 'b']],
      ],
      // bash: <1>
      [
        'set with a word the walk does not know',
        `set -- a; set $o b; printf '<%s>' $#`,
        'bash',
        [['<$#>']],
      ],
      // bash: <a b>; dash: <a b>
      [
        '"$@" assigned where there are two parameters',
        `set -- a b; x="$@"; printf '<%s>' "$x"`,
        'bash',
        [['<$x>']],
      ],
      // bash: <a b>; dash: <a b>
      [
        '"$*" under the default IFS',
        `set -- a b; printf '<%s>' "$*"`,
        'bash',
        [['a b']],
      ],
      // bash: <ab>; dash: <ab>
      [
        '"$*" under an empty IFS',
        `IFS=; set -- a b; printf '<%s>' "$*"`,
        'bash',
        [['ab']],
      ],
      // bash: <a b>; dash: <a b>; zsh: <a b>
      [
        '"$*" once IFS is unset',
        `unset IFS; set -- a b; printf '<%s>' "$*"`,
        'bash',
        [['a b']],
      ],
      // bash: <>
      [
        'a parameter past the last',
        `set -- a; printf '<%s>' "$2"`,
        'bash',
        [['']],
      ],
      // bash: <bash>
      ['$0', `set -- a; printf '<%s>' "$0"`, 'bash', [['<$0>']]],
      // bash: <a><b>
      [
        'an unquoted $@ with an empty parameter in bash, which makes no field of it',
        `set -- a '' b; printf '<%s>' $@`,
        'bash',
        [['a', 'b']],
      ],
      // dash: <a><b>; sh as bash: <a><b>
      [
        'an unquoted $@ with an empty parameter in sh',
        `set -- a '' b; printf '<%s>' $@`,
        'posix',
        [['a', 'b']],
      ],
      // zsh: <a><b>
      [
        'an unquoted $@ with an empty parameter in zsh',
        `set -- a '' b; printf '<%s>' $@`,
        'zsh',
        [['a', 'b']],
      ],
      // bash: <xa><by>; dash: <xa><by>; zsh: <xa><by>
      [
        'an unquoted $@ with an empty parameter inside a word',
        `set -- a '' b; printf '<%s>' x$@y`,
        'bash',
        [['xa', 'by']],
      ],
      // bash: <x><b>; dash: <x><b>
      [
        'an unquoted $@ whose first parameter is empty, after text',
        `set -- '' b; printf '<%s>' x$@`,
        'bash',
        [['x', 'b']],
      ],
      // zsh: no matches found: *.ts
      ["zsh's ${~P}", `P='*.ts'; printf '<%s>' \${~P}`, 'zsh', [['<${~P}>']]],
      // zsh: <a><b>, with the files a and b
      [
        "an alternative in zsh's ${~x}",
        "x='(a|b)'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: <a><b>, with the files a and b
      [
        "a | with no parentheses in zsh's ${~x}",
        "x='a|b'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: <ab>, with the file ab
      [
        "a group with no | in zsh's ${~x}",
        "x='(a)b'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: bad pattern: [ab
      [
        "an open [ in zsh's ${~x}",
        "x='[ab'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: <a><b>
      [
        'zsh\'s "${=x}", which splits inside quotes',
        `x='a b'; printf '<%s>' "\${=x}"`,
        'zsh',
        [['<${=x}>']],
      ],
      // zsh: <b>
      [
        'a call with zsh\'s "${(f)x}", which makes a field of each line',
        `x=$'a\\nb'; f() { printf '<%s>' "$2"; }; f "\${(f)x}" c`,
        'zsh',
        [['<$2>']],
      ],
      // zsh: <3>, with the file 3
      [
        "a range in zsh's ${~x}",
        "x='<1-5>'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: <^x>, and the other files under extended_glob
      [
        "a ^ in zsh's ${~x}",
        "x='^x'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: <x#>, and the files x and xx under extended_glob
      [
        "a # in zsh's ${~x}",
        "x='x#'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: </home/me/q>
      [
        "a ~ that starts zsh's ${~x}",
        "x='~/q'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: the path of ls
      [
        "a = that starts zsh's ${~x}",
        "x='=ls'; printf '<%s>' ${~x}",
        'zsh',
        [['<${~x}>']],
      ],
      // zsh: <q:~/b>
      [
        'a ~ after a : of a value under glob_subst, which stays',
        "setopt globsubst; x='q:~/b'; printf '<%s>' $x",
        'zsh',
        [['q:~/b']],
      ],
      // zsh: <x~y>
      [
        "a ~ inside zsh's ${~x}, which is no pattern alone",
        "x='x~y'; printf '<%s>' ${~x}",
        'zsh',
        [['x~y']],
      ],
      // zsh: <(a|b)>
      [
        'an alternative in a value in zsh, which matches none without glob_subst',
        "x='(a|b)'; printf '<%s>' $x",
        'zsh',
        [['(a|b)']],
      ],
      // zsh: no matches found: *.ts
      [
        "zsh's glob_subst",
        `setopt globsubst; P='*.ts'; printf '<%s>' $P`,
        'zsh',
        [['<$P>']],
      ],
      // zsh: <*.ts> (no file matches, and sh emulation leaves the pattern)
      [
        "zsh's sh emulation, which matches a value against the files",
        `emulate sh; P='*.ts'; printf '<%s>' $P`,
        'zsh',
        [['<$P>']],
      ],
      // zsh: <a><b>
      [
        "zsh's set -y",
        `set -y; P='a b'; printf '<%s>' $P`,
        'zsh',
        [['a', 'b']],
      ],
      // zsh: <a><><b><>; bash: <a><><b>
      [
        'an IFS the line sets in zsh, whose fields differ from bash',
        `setopt shwordsplit; IFS=,; P='a,,b,'; printf '<%s>' $P`,
        'zsh',
        [['<$P>']],
      ],
      // bash: <y>
      [
        'a call with "${a[@]}", which may make any number of fields',
        `a=(x y); f() { printf '<%s>' "$2"; }; f "\${a[@]}" b`,
        'bash',
        [['<$2>']],
      ],
      // bash: <a>
      [
        'text the walk does not read',
        `set -- a; eval "$x"; printf '<%s>' "$1"`,
        'bash',
        [['<$1>']],
      ],
      // bash: <a>
      [
        'a branch that leaves them',
        `set -- a; if [ -n "$x" ]; then :; fi; printf '<%s>' "$1"`,
        'bash',
        [['a']],
      ],
      // bash: <a><c><2>
      [
        'two paths that set two lists',
        `if [ -n "$x" ]; then set -- a b; else set -- a c; fi; printf '<%s>' "$1" "$2" $#`,
        'bash',
        [['a', '<$2>', '2']],
      ],
      // bash: <2>
      [
        'two paths that set lists of two lengths',
        `if [ -n "$x" ]; then set -- a; else set -- a b; fi; printf '<%s>' $#`,
        'bash',
        [['<$#>']],
      ],
      // bash: <3>
      [
        'a loop that shifts',
        `set -- a b c; while [ -n "$x" ]; do shift; done; printf '<%s>' $#`,
        'bash',
        [['<$#>']],
      ],
      // bash: <a><b>
      [
        'bash -s and its words',
        "bash -s a b <<'EOF'\nprintf '<%s>' \"$@\"\nEOF",
        'bash',
        [['a', 'b']],
      ],
      // zsh: <a>
      [
        "a zsh anonymous function's words",
        `() { printf '<%s>' "$1"; } a`,
        'zsh',
        [['a']],
      ],
      // bash: <a>
      [
        'a function named as a declaration builtin',
        `function export { printf '<%s>' "$1"; }; export a`,
        'bash',
        [['a']],
      ],
      // bash: <a><b>
      [
        'for NAME with no in, which goes over them',
        `set -- a b; for x; do printf '<%s>' "$x"; done`,
        'bash',
        [['a'], ['b']],
      ],
    ] as const,
    ([shape, text, variant, expected]) =>
      test(`the words of each printf after ${shape} are the fields the shell gives it`, async () => {
        // Act
        const seen = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, variant).walk(START),
          )
        )
          .filter(
            (item): item is ProgramCommand =>
              item.kind === 'program' && item.name === 'printf',
          )
          .map((item) =>
            item.args
              .slice(1)
              .map((word) =>
                word.kind === 'known' ? word.value : `<${word.text}>`,
              ),
          );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('yields an unwalked script for a shell nested past depth 4, and not its command', async () => {
    // Arrange
    const nest = (script: string) => `bash -c ${JSON.stringify(script)}`;
    const text = nest(nest(nest(nest(nest('git push')))));

    // Act
    const items = await Array.fromAsync(
      new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
    );

    // Assert
    assert.deepEqual(
      items.map((item) =>
        item.kind === 'unwalked'
          ? `unwalked ${item.reason} ${item.by.depth}`
          : `${item.kind} ${item.depth}`,
      ),
      [
        'script 0',
        'program 0',
        'script 1',
        'program 1',
        'script 2',
        'program 2',
        'script 3',
        'program 3',
        'script 4',
        'program 4',
        'unwalked depth 4',
      ],
    );
  });

  test('yields an unwalked script for an eval nested past 4 evals', async () => {
    // Arrange
    const text = `eval "eval \\"eval \\\\\\"eval \\\\\\\\\\\\\\"eval git\\\\\\\\\\\\\\"\\\\\\"\\""`;

    // Act
    const items = await Array.fromAsync(
      new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
    );

    // Assert
    assert.deepEqual(
      items
        .filter((item) => item.kind !== 'script')
        .map((item) =>
          item.kind === 'unwalked'
            ? `unwalked ${item.reason}`
            : item.kind === 'program'
              ? item.name
              : item.kind,
        ),
      ['eval', 'eval', 'eval', 'eval', 'eval', 'unwalked depth'],
    );
  });

  test('throws ShellSyntaxError from the iterator at a nested script not in its variant', async () => {
    // Arrange
    const iterator = new ShellParser(SH_SYNTAX)
      .parse(`ls && bash -c 'echo "x'`, 'bash')
      .walk(START);
    const before: string[] = [];

    // Act
    const walking = () =>
      Array.fromAsync(iterator, ({ kind }) => before.push(kind));

    // Assert
    await assert.rejects(walking, (error) => {
      assert.ok(error instanceof ShellSyntaxError);
      assert.deepEqual(
        [error.text, error.variant, error.line, error.column],
        ['echo "x', 'bash', 1, 6],
      );
      return true;
    });
    assert.deepEqual(before, ['script', 'program', 'program']);
  });

  void test.each(
    [
      [
        'an sh -c script in POSIX sh',
        `sh -c 'echo \${a[0]}'`,
        'echo ${a[0]}',
        'posix',
      ],
      [
        'a heredoc fed to zsh',
        "zsh <<'EOF'\necho \"open\nEOF",
        'echo "open\n',
        'zsh',
      ],
    ] as const,
    ([shape, text, nested, variant]) =>
      test(`throws ShellSyntaxError with the nested text and variant of ${shape}`, async () => {
        // Act
        const walking = () =>
          Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
          );

        // Assert
        await assert.rejects(walking, (error) => {
          assert.ok(error instanceof ShellSyntaxError);
          assert.deepEqual([error.text, error.variant], [nested, variant]);
          return true;
        });
      }),
  );

  test('break stops the walk before it parses a later nested script', async () => {
    // Arrange
    const line = new ShellParser(SH_SYNTAX).parse(
      `ls; bash -c 'echo "x'`,
      'bash',
    );
    const seen: string[] = [];

    // Act
    for await (const item of line.walk(START)) {
      if (item.kind !== 'program') continue;
      seen.push(item.name);
      break;
    }

    // Assert
    assert.deepEqual(seen, ['ls']);
  });

  test('a stopped walk can start again from the line', async () => {
    // Arrange
    const line = new ShellParser(SH_SYNTAX).parse('ls; pwd', 'bash');
    for await (const item of line.walk(START))
      if (item.kind === 'program') break;

    // Act
    const names = (await Array.fromAsync(line.walk(START)))
      .filter((item) => item.kind === 'program')
      .map((item) => item.name);

    // Assert
    assert.deepEqual(names, ['ls', 'pwd']);
  });
});

suite('wrappers', () => {
  void test.each(
    [
      ['sudo -u root sed -i s/a/b/ f', 'sed', ['sudo -u root']],
      [
        'sudo -u root timeout -s KILL 5 nx test',
        'nx',
        ['sudo -u root', 'timeout -s KILL 5'],
      ],
      ['timeout --signal=KILL 5 git push', 'git', ['timeout --signal=KILL 5']],
      ['gtimeout -k 30 900 npm test', 'npm', ['gtimeout -k 30 900']],
      ['env FOO=1 git status', 'git', ['env FOO=1']],
      ['nice -n 5 make', 'make', ['nice -n 5']],
      ['nohup node server.js', 'node', ['nohup']],
      ['caffeinate -i -t 60 npm test', 'npm', ['caffeinate -i -t 60']],
      ['command -p git log', 'git', ['command -p']],
      ['builtin cd /a', 'cd', ['builtin']],
      ['noglob rm *', 'rm', ['noglob']],
      ['nocorrect git push', 'git', ['nocorrect']],
      ['exec -a name git push', 'git', ['exec -a name']],
      ['/usr/bin/time -o f git log', 'git', ['time -o f']],
      ['/usr/bin/env -i git log', 'git', ['env -i']],
      ['npx agent-backlog list', 'agent-backlog', ['npx']],
      ['npx -y --package=tsx tsx a.ts', 'tsx', ['npx -y --package=tsx']],
      ['npx -p pkg -- cmd --flag', 'cmd', ['npx -p pkg --']],
      ['npm exec agent-backlog list', 'agent-backlog', ['npm exec']],
      ['npm exec -y -p pkg -- cmd --flag', 'pkg', ['npm exec -y -p --']],
      ['npm exec tsc --offline -- --noEmit', 'tsc', ['npm exec --offline --']],
      [
        'npm -w app exec --package=tsx tsx a.ts',
        'tsx',
        ['npm -w app exec --package=tsx'],
      ],
      ['pnpx -s cowsay hi', 'cowsay', ['pnpx -s']],
      ['pnpx --package=cowsay cowsay hi', 'cowsay', ['pnpx --package=cowsay']],
      ['pnpm exec tsc -b', 'tsc', ['pnpm exec']],
      [
        'pnpm --filter app exec -r vitest',
        'vitest',
        ['pnpm --filter app exec -r'],
      ],
      ['bunx --bun vite build', 'vite', ['bunx --bun']],
      ['busybox ls -la', 'ls', ['busybox']],
      ['busybox env A=1 git push', 'git', ['busybox', 'env A=1']],
      ['bunx -p @scope/pkg tool', 'tool', ['bunx -p @scope/pkg']],
      [
        'sudo env A=1 timeout 5 git push',
        'git',
        ['sudo', 'env A=1', 'timeout 5'],
      ],
      ['nice -5 git push', 'git', ['nice -5']],
      ['nice --adjustment=5 git push', 'git', ['nice --adjustment=5']],
      ['env --debug git push', 'git', ['env --debug']],
      [
        'env --default-signal=PIPE git push',
        'git',
        ['env --default-signal=PIPE'],
      ],
      ['timeout -f 5 git push', 'git', ['timeout -f 5']],
      ['time -f %e git push', 'git', ['time -f %e']],
      ['npx --silent agent-backlog close 1', 'agent-backlog', ['npx --silent']],
      ['setsid -w git push', 'git', ['setsid -w']],
      ['stdbuf -oL git push', 'git', ['stdbuf -oL']],
      ['flock -n /tmp/l git push', 'git', ['flock -n /tmp/l']],
      ['ionice -c3 git push', 'git', ['ionice -c3']],
      ['chroot /r git push', 'git', ['chroot /r']],
      ['doas -u root git push', 'git', ['doas -u root']],
      ['script -q log git push', 'git', ['script -q log']],
      ['timeout -q 5 git push', 'git', ['timeout -q 5']],
      ['timeout --quiet 5 git push', 'git', ['timeout --quiet 5']],
      ['chroot -u nobody /r git push', 'git', ['chroot -u nobody /r']],
      ['doas -a style git push', 'git', ['doas -a style']],
      ['env --quoting-style=c git push', 'git', ['env --quoting-style=c']],
      ['flock --start 0 /tmp/l git push', 'git', ['flock --start 0 /tmp/l']],
      ['caffeinate -s -w 1 git push', 'git', ['caffeinate -s -w 1']],
      ['sudo FOO=1 -u root git push', 'git', ['sudo FOO=1 -u root']],
      ['sudo -- FOO=1 git push', 'FOO=1', ['sudo --']],
      ['timeout 1e1 git push', 'git', ['timeout 1e1']],
      ['timeout .5 git push', 'git', ['timeout .5']],
      ['timeout inf git push', 'git', ['timeout inf']],
      ['timeout 0x10 git push', 'git', ['timeout 0x10']],
      ['npx --no-install prettier --check .', 'prettier', ['npx --no-install']],
      [
        'npx --no-install --prefix /tmp prettier',
        'prettier',
        ['npx --no-install --prefix /tmp'],
      ],
      [
        'npx --no --prefix /tmp prettier',
        'prettier',
        ['npx --no --prefix /tmp'],
      ],
      [
        'npx --yes --registry https://r --cache /c --userconfig u tsc',
        'tsc',
        ['npx --yes --registry https://r --cache /c --userconfig u'],
      ],
      [
        'npx -y -w app --include-workspace-root --workspaces tsc',
        'tsc',
        ['npx -y -w app --include-workspace-root --workspaces'],
      ],
      ['npx --loglevel=silent -d tsc -b', 'tsc', ['npx --loglevel=silent -d']],
      ['npm --prefix /p x -- tsc --noEmit', 'tsc', ['npm --prefix /p x --']],
    ] as const,
    ([text, name, wrappers]) =>
      test(`${text} runs ${name} behind its wrappers`, async () => {
        // Act
        const [command] = await programs(text);

        // Assert
        assert.deepEqual(
          [
            command?.name,
            command?.wrappers.map((wrapper) =>
              [wrapper.name, ...wrapper.words.map((word) => word.text)].join(
                ' ',
              ),
            ),
          ],
          [name, wrappers],
        );
      }),
  );

  void test.each(
    [
      ['npx alone', 'npx', 'npx'],
      ['npm exec alone', 'npm exec', 'npm'],
      ['npm without exec', 'npm install', 'npm'],
      ['sudo with no command', 'sudo -u root', 'sudo'],
      ['env that prints the environment', 'env A=1', 'env'],
      [
        'a wrapper option the synopsis does not have',
        'sudo --bogus git',
        'sudo',
      ],
      ['timeout with no duration', 'timeout git push', 'timeout'],
      ['pnpm with a builtin alias', 'pnpm i -D nx', 'pnpm'],
      ['pnpm test, which runs only a script in pnpm 12', 'pnpm test', 'pnpm'],
      ['pnpm start, which runs a script or server.js', 'pnpm start', 'pnpm'],
      ['pnpm run, which runs only a script', 'pnpm run nx', 'pnpm'],
      ['pnpm -v, which prints its version', 'pnpm -v nx', 'pnpm'],
      [
        'pnpm after an option it does not have, before a builtin',
        'pnpm --bogus install',
        'pnpm',
      ],
      ['yarn with a builtin', 'yarn add nx', 'yarn'],
      ['yarn run with no name', 'yarn run', 'yarn'],
      ['yarn --version', 'yarn --version nx', 'yarn'],
      ['pnpm without exec', 'pnpm install', 'pnpm'],
      [
        'a path whose base name is a precommand modifier, which only a builtin is',
        './command git',
        'command',
      ],
      ['sudo -e, which edits files', 'sudo -e /etc/hosts', 'sudo'],
      ['command -v, which names programs', 'command -v git', 'command'],
      ['ionice -p, which acts on a running process', 'ionice -p 123', 'ionice'],
      ['nice --help, which prints its help', 'nice --help git push', 'nice'],
      ['env --help', 'env --help git push', 'env'],
      ['timeout --version', 'timeout --version 5 git push', 'timeout'],
      ['nohup --version', 'nohup --version git push', 'nohup'],
      ['setsid --help, of util-linux', 'setsid --help git push', 'setsid'],
      ['flock -V, of util-linux', 'flock -V /tmp/l git push', 'flock'],
      [
        'sudo -h with no host, which prints its help',
        'sudo -h git push',
        'sudo',
      ],
      ['/usr/bin/time --help', '/usr/bin/time --help git push', 'time'],
      ['busybox with no applet', 'busybox', 'busybox'],
      ['busybox --help', 'busybox --help sh', 'busybox'],
      ['busybox --install', 'busybox --install /bin', 'busybox'],
      ['busybox --list', 'busybox --list sh', 'busybox'],
      ['busybox --list-full', 'busybox --list-full sh', 'busybox'],
      ['busybox --show, which prints a script', 'busybox --show sh', 'busybox'],
      ['busybox -s, which names no applet', 'busybox -s sh', 'busybox'],
      [
        'npm with an option before another subcommand',
        'npm --bogus install',
        'npm',
      ],
      ['env -u with no value', 'env -u', 'env'],
      ['sudo -u with no value', 'sudo -u', 'sudo'],
      ['nice -n with no value', 'nice -n', 'nice'],
      ['timeout -k with no value', 'timeout -k', 'timeout'],
      ['pnpm -C with no value', 'pnpm -C', 'pnpm'],
      ['pnpm --registry with no value', 'pnpm --registry', 'pnpm'],
      [
        'pnpm exec --resume-from with no value',
        'pnpm exec --resume-from',
        'pnpm',
      ],
      ['pnpm exec -F with no value', 'pnpm exec -F', 'pnpm'],
      ['su -c with no value', 'su -c', 'su'],
      ['script -c with no value', 'script -c', 'script'],
    ] as const,
    ([shape, text, name]) =>
      test(`${shape} is the program itself`, async () => {
        // Act
        const [command] = await programs(text);

        // Assert
        assert.deepEqual([command?.name, command?.wrappers], [name, []]);
      }),
  );

  // A wrapper whose last option has no value stops with a usage error, and the shell goes on.
  void test.each(
    [
      ['env -u; git push', ['env -u', 'git push']],
      ['nice -n; git push --force', ['nice -n', 'git push --force']],
      ['su -c; git push', ['su -c', 'git push']],
      ['script -c; git push', ['script -c', 'git push']],
      ['env -u && git push', ['env -u', 'git push']],
      ['git status | env -u', ['git status', 'env -u']],
      ['env -u A git push', ['git push']],
    ] as const,
    ([text, expected]) =>
      test(`${text} runs ${expected.join(' and ')}`, async () => {
        // Act
        const commands = await programs(text);

        // Assert
        assert.deepEqual(
          commands.map(({ program, args }) =>
            [program, ...args].map((word) => word.text).join(' '),
          ),
          expected,
        );
      }),
  );

  // noglob only turns off filename generation for the words (zshmisc(1), Precommand
  // Modifiers), so zsh still runs the function: zsh 5.9.1 -f runs git push.
  test('zsh runs a function behind noglob, and then the commands of its body', async () => {
    // Act
    const items = await Array.fromAsync(
      new ShellParser(SH_SYNTAX)
        .parse('f() { git push; }; noglob f $x', 'zsh')
        .walk(START),
    );

    // Assert
    assert.deepEqual(
      items
        .filter((item) => item.kind === 'program')
        .map(({ name, args, wrappers }) => [
          name,
          args.map(wordText),
          wrappers,
        ]),
      [
        ['f', ['$x'], [{ name: 'noglob', words: [] }]],
        ['git', ['push'], []],
      ],
    );
  });

  // Each row was run in npm 12.2.3 first, with a stub bin in the place of the program.
  void test.each(
    [
      [
        'npm exec, with the -- after the command that npm drops',
        'npm exec nx run a -- --flag',
        ['null nx run a --flag'],
      ],
      [
        'npm exec, with a -- after the command',
        'npm exec git -- push',
        ['null git push'],
      ],
      [
        'npm exec, with a switch of npm after the command',
        'npm exec tsc --json x',
        ['null tsc x'],
      ],
      [
        'npm exec, with letters that npm reads as its shorthands -f -l -a -g',
        'npm exec tsc --flag',
        ['null tsc'],
      ],
      [
        'npm exec --, which gives the command every word after it',
        'npm exec -- tsc --json x',
        ['null tsc --json x'],
      ],
      [
        'npm exe, the abbreviation of exec',
        'npm exe git push',
        ['null git push'],
      ],
      [
        'npm exec --package, with a switch of npm after the command',
        'npm exec --package=pkg cmd a --json',
        ['null cmd a'],
      ],
      [
        'npx, which puts -- before the command',
        'npx tsc --noEmit',
        ['null tsc --noEmit'],
      ],
      [
        'npx, with a -c of the command',
        `npx tsc -c 'git push'`,
        ['null tsc -c git push'],
      ],
      [
        'npx --yes, with an option of the command',
        'npx --yes tsc --bogus',
        ['null tsc --bogus'],
      ],
      [
        'npx --no, which takes the command as its value, with a switch of npm',
        'npx --no tsc --json x',
        ['null tsc x'],
      ],
      [
        'npx --no, with words after the command',
        'npx --no prettier a b',
        ['null prettier a b'],
      ],
      ['npx -p pkg cmd', 'npx -p pkg cmd a --json', ['null cmd a --json']],
      [
        'npm exec with a command it does not know, which is the program',
        'npm exec -- $x a',
        ['null $x a'],
      ],
      [
        'npx with options of npm in a value that the shell splits',
        `x='--yes git'; npx $x push`,
        ['null git push'],
      ],
      [
        'npx with no command, whose shell reads its script from stdin',
        String.raw`printf 'git push\n' | npx`,
        [String.raw`/start printf git push\n`, 'null npx', 'null git push'],
      ],
      [
        'npx with a script-shell from the environment',
        'npm_config_script_shell=/bin/evil npx tsc a',
        ['null tsc a', 'unwalked npm-environment'],
      ],
      [
        'npx with no command and a call from the environment',
        `NPM_CONFIG_CALL='git push' npx`,
        ['null npx', 'unwalked npm-environment'],
      ],
      [
        'npx after a script the walk does not read, which may export a script-shell',
        `eval "$x"; npx tsc a`,
        [
          '/start eval $x',
          'unwalked unknown-text',
          'null tsc a',
          'unwalked npm-environment',
        ],
      ],
      [
        'npx with a command and a call from the environment, a usage error',
        `NPM_CONFIG_CALL='git push' npx tsc a`,
        ['null tsc a'],
      ],
      [
        'npx with a prefix from the environment, which moves no program',
        'npm_config_prefix=/tmp npx tsc a',
        ['null tsc a'],
      ],
      // npm 12.2.3: the bin printed NODE_OPTIONS=--require …/evil.cjs after
      // PRELOADED-CODE-RAN.
      [
        'npx with node-options from the environment, which npm exports as NODE_OPTIONS',
        `npm_config_node_options='--require ./pwn.cjs' npx tsc a`,
        ['null tsc a', 'unwalked npm-environment'],
      ],
      // npm 12.2.3: the bin printed EDITOR=./pwn.
      [
        'npx with an editor from the environment, which npm exports as EDITOR',
        'NPM_CONFIG_EDITOR=./pwn npx tsc a',
        ['null tsc a', 'unwalked npm-environment'],
      ],
      // node-gyp and git run only while npm installs a package, which runs that package's
      // own install scripts the walk does not read; neither changes the program npx runs.
      [
        'npx with a node-gyp from the environment, which only an install runs',
        'npm_config_node_gyp=./pwn npx tsc a',
        ['null tsc a'],
      ],
      [
        'npx with a git from the environment, which only an install runs',
        'npm_config_git=./pwn npx tsc a',
        ['null tsc a'],
      ],
      [
        'npx --node-gyp, which only an install runs',
        'npx --node-gyp=./pwn tsc a',
        ['null tsc a'],
      ],
      [
        'npx --git, which only an install runs',
        'npx --git=./pwn tsc a',
        ['null tsc a'],
      ],
      // npm 12.2.3 puts run-script's node-gyp-bin on PATH, whose node-gyp runs `node
      // "$npm_config_node_gyp"`: `npm_config_node_gyp=/tmp/evil.js npx -c 'node-gyp
      // configure'` printed EVIL ran with configure.
      [
        'npx node-gyp with a node-gyp from the environment',
        'npm_config_node_gyp=./pwn npx node-gyp rebuild',
        ['null node-gyp rebuild', 'unwalked npm-environment'],
      ],
      [
        'npx -c of node-gyp with a node-gyp from the environment',
        `npm_config_node_gyp=./pwn npx -c 'node-gyp configure'`,
        [
          'null npx -c node-gyp configure',
          'null node-gyp configure',
          'unwalked npm-environment',
        ],
      ],
      [
        'npx of a shell that runs node-gyp, with a node-gyp from the environment',
        `npm_config_node_gyp=./pwn npx sh -c 'node-gyp rebuild'`,
        [
          'null sh -c node-gyp rebuild',
          'null node-gyp rebuild',
          'unwalked npm-environment',
        ],
      ],
      [
        'npx -c of another program with a node-gyp from the environment',
        `npm_config_node_gyp=./pwn npx -c 'tsc a'`,
        ['null npx -c tsc a', 'null tsc a'],
      ],
      [
        'npx -c of node-gyp on another machine with a node-gyp from the environment',
        `npm_config_node_gyp=./pwn npx -c 'ssh h node-gyp rebuild'`,
        [
          'null npx -c ssh h node-gyp rebuild',
          'null ssh h node-gyp rebuild',
          'ssh node-gyp rebuild',
        ],
      ],
      [
        'npx --node-gyp with no command, whose shell reads its script from stdin',
        String.raw`printf 'node-gyp\n' | npx --node-gyp=./pwn`,
        [
          String.raw`/start printf node-gyp\n`,
          '/start npx --node-gyp=./pwn',
          'unwalked unknown-option',
        ],
      ],
      [
        'a shell of node-gyp with no npm, which reads no node-gyp key',
        `npm_config_node_gyp=./pwn sh -c 'node-gyp rebuild'`,
        ['/start sh -c node-gyp rebuild', '/start node-gyp rebuild'],
      ],
      [
        'node-gyp with no npm, which reads no node-gyp key',
        'npm_config_node_gyp=./pwn node-gyp rebuild',
        ['/start node-gyp rebuild'],
      ],
      [
        'npx -c of node-gyp with no node-gyp key',
        `npx -c 'node-gyp rebuild'`,
        ['null npx -c node-gyp rebuild', 'null node-gyp rebuild'],
      ],
      [
        'npx node-gyp with no node-gyp key',
        'npx node-gyp rebuild',
        ['null node-gyp rebuild'],
      ],
      [
        'npx --node-gyp with node-gyp, which npm exports to it',
        'npx --node-gyp=./pwn node-gyp rebuild',
        ['null node-gyp rebuild', 'unwalked npm-environment'],
      ],
      [
        'npm exec --node-gyp with a -c script, which may run node-gyp',
        `npm exec --node-gyp=./pwn -c 'node-gyp rebuild'`,
        [
          '/start npm exec --node-gyp=./pwn -c node-gyp rebuild',
          'unwalked unknown-option',
        ],
      ],
      // npm 12.2.3: `npm_config_shell=stub.sh npx envbin` ran envbin, not stub.sh.
      [
        'npx with a shell from the environment, which only npm explore runs',
        'npm_config_shell=/bin/evil npx tsc a',
        ['null tsc a'],
      ],
      // npm 12.2.3: env 'npm_config_script-shell=stub.sh' npx envbin printed
      // STUB-SHELL -c 'envbin'; GNU env sets a name that holds `-`.
      [
        'npx after an env operand whose name holds -',
        `env 'npm_config_script-shell=./stub.sh' npx tsc a`,
        ['null tsc a', 'unwalked npm-environment'],
      ],
      // npm 12.2.3: env 'npm_config_node-options=--require evil.cjs' npx envbin printed
      // PRELOADED-CODE-RAN.
      [
        'npx after an env operand of node-options whose name holds -',
        `env 'npm_config_node-options=--require ./pwn.cjs' npx tsc a`,
        ['null tsc a', 'unwalked npm-environment'],
      ],
      [
        'npx after an env operand whose name the walk does not know',
        'env -- "$n=x" npx tsc a',
        ['null tsc a', 'unwalked npm-environment'],
      ],
      // pnpm 12.29.0: `PNPM_CONFIG_NODE_OPTIONS=--require=hook.cjs pnpm exec node -e …`
      // printed HOOKED by node-options, and so did pnpm_config_node_options.
      [
        'pnpm exec with node-options from the environment, which pnpm exports as NODE_OPTIONS',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pnpm exec tsc a',
        ['/start tsc a', 'unwalked npm-environment'],
      ],
      [
        'pnpm exec with node-options from the environment in lower case',
        'pnpm_config_node_options=--require=./pwn.cjs pnpm exec tsc a',
        ['/start tsc a', 'unwalked npm-environment'],
      ],
      [
        'pnpm exec -c with node-options from the environment',
        `PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pnpm exec -c 'tsc a'`,
        ['/start pnpm exec -c tsc a', 'unwalked npm-environment'],
      ],
      [
        'pnpm exec after its own options, with node-options from the environment',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pnpm -C /p exec tsc a',
        ['/p tsc a', 'unwalked npm-environment'],
      ],
      [
        'pnpm exec after a script the walk does not read, which may export node-options',
        `eval "$x"; pnpm exec tsc a`,
        [
          '/start eval $x',
          'unwalked unknown-text',
          'null tsc a',
          'unwalked npm-environment',
        ],
      ],
      // pnpm 12.29.0 printed no HOOKED line for each of these.
      [
        "pnpm exec with npm's node-options, which pnpm 12 does not read",
        'npm_config_node_options=--require=./pwn.cjs pnpm exec tsc a',
        ['/start tsc a'],
      ],
      [
        'pnpm exec with node-options in mixed case, which pnpm 12 does not read',
        'pnpm_config_NODE_OPTIONS=--require=./pwn.cjs pnpm exec tsc a',
        ['/start tsc a'],
      ],
      [
        'pnpm exec with node-options whose name holds -, which pnpm 12 does not read',
        `env 'pnpm_config_node-options=--require=./pwn.cjs' pnpm exec tsc a`,
        ['/start tsc a'],
      ],
      [
        'pnpm exec with empty node-options',
        'PNPM_CONFIG_NODE_OPTIONS= pnpm exec tsc a',
        ['/start tsc a'],
      ],
      [
        'pnpm exec with a script-shell from the environment, which changes nothing',
        'PNPM_CONFIG_SCRIPT_SHELL=./stub.sh pnpm exec tsc a',
        ['/start tsc a'],
      ],
      [
        'pnpm dlx with node-options from the environment, which it does not apply',
        'pnpm_config_node_options=--require=./pwn.cjs pnpm dlx tsc a',
        ['/start tsc a'],
      ],
      [
        'pnpx with node-options from the environment, which it does not apply',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pnpx tsc a',
        ['/start tsc a'],
      ],
      [
        'pnpm with no command after exec, which is the program',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pnpm exec',
        ['/start pnpm exec'],
      ],
      // #9152: pnpm runs a name that no script has as pnpm exec, with node-options (pnpm 11's
      // run handler; pnpm 12.29.0 ran a bin of the name with no script).
      [
        'pnpm with a name that is no builtin, which pnpm runs as exec',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pnpm nx a',
        ['/start nx a', 'unwalked npm-environment'],
      ],
      [
        'pn, the second name of pnpm 12',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pn exec tsc a',
        ['/start tsc a', 'unwalked npm-environment'],
      ],
      [
        'pnpm with a builtin, which runs no program of the line',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs pnpm install',
        ['/start pnpm install'],
      ],
      [
        'yarn with a name that is no builtin, which reads no pnpm config',
        'PNPM_CONFIG_NODE_OPTIONS=--require=./pwn.cjs yarn nx',
        ['/start nx'],
      ],
      [
        'pnpm --env-file, whose file the walk does not read',
        'pnpm --env-file .env nx',
        ['/start nx', 'unwalked npm-environment'],
      ],
      // #9050: pnpm 12.29.0 takes its global options after exec too, up to the command.
      ['pnpm exec -y', 'pnpm exec -y git push', ['/start git push']],
      ['pnpm exec --yes', 'pnpm exec --yes git push', ['/start git push']],
      [
        'pnpm exec --registry=URL',
        'pnpm exec --registry=https://r.example git push',
        ['/start git push'],
      ],
      // pnpm gets the words exec, --registry=, git and push (bash 5.3.9 with a stub, pnpm not
      // run), of which clap gives the option an empty value (clap_lex 1.1.2 to_long).
      [
        'pnpm exec --registry= with no text after it',
        'pnpm exec --registry= git push',
        ['/start git push'],
      ],
      [
        'pnpm exec --registry= with empty quotes after it',
        'pnpm exec --registry="" git push',
        ['/start git push'],
      ],
      [
        'pnpm exec --resume-from= with no text after it',
        'pnpm exec --resume-from= git push',
        ['/start git push'],
      ],
      [
        'pnpm exec --registry with its value in the next word',
        'pnpm exec --registry https://r.example git push',
        ['/start git push'],
      ],
      [
        'pnpm exec --registry with an unquoted value, of which the shell may make no word',
        'pnpm exec --registry $U echo git push',
        [
          '/start pnpm exec --registry $U echo git push',
          'unwalked unknown-option',
        ],
      ],
      [
        'pnpm exec --registry with an unquoted value that is unset',
        'unset U; pnpm exec --registry $U echo git push',
        [
          '/start unset U',
          '/start pnpm exec --registry $U echo git push',
          'unwalked unknown-option',
        ],
      ],
      [
        'pnpm exec --registry with an empty unquoted value, so its URL is the next word',
        'U=; pnpm exec --registry $U echo git push',
        ['/start git push'],
      ],
      [
        'pnpm exec --registry with a quoted value, which is one word',
        'pnpm exec --registry "$U" echo git push',
        ['/start echo git push'],
      ],
      [
        'pnpm exec --env-file=FILE, whose file the walk does not read',
        'pnpm exec --env-file=.env git push',
        ['/start git push', 'unwalked npm-environment'],
      ],
      [
        'pnpm exec --env-file with its value in the next word',
        'pnpm exec --env-file .env git push',
        ['/start git push', 'unwalked npm-environment'],
      ],
      // The file may set PNPM_CONFIG_NODE_OPTIONS, as the environment may above.
      [
        'pnpm exec --env-file with -c',
        `pnpm exec --env-file .env -c 'tsc a'`,
        [
          '/start pnpm exec --env-file .env -c tsc a',
          'unwalked npm-environment',
        ],
      ],
      [
        'pnpm --env-file before exec -c',
        `pnpm --env-file .env exec -c 'tsc a'`,
        [
          '/start pnpm --env-file .env exec -c tsc a',
          'unwalked npm-environment',
        ],
      ],
      [
        'pnpm --env-file before exec, whose file the walk does not read',
        'pnpm --env-file .env exec git push',
        ['/start git push', 'unwalked npm-environment'],
      ],
      [
        'pnpm exec -c with no --env-file',
        `pnpm exec -c 'tsc a'`,
        ['/start pnpm exec -c tsc a', '/start tsc a'],
      ],
      [
        'pnpm exec --config.KEY, whose key the walk does not judge',
        'pnpm exec --config.foo=bar git push',
        [
          '/start pnpm exec --config.foo=bar git push',
          'unwalked unknown-option',
        ],
      ],
      ['pnpm -C before a name', 'pnpm -C /p nx test', ['/p nx test']],
      [
        'pnpm -r before a name, in the folder of each package',
        'pnpm -r nx',
        ['null nx'],
      ],
      ['yarn --cwd before a name', 'yarn --cwd /p nx', ['/p nx']],
      [
        'yarn with a folder for its first word, which yarn 4 reads the words after in',
        'yarn ./packages/app nx build',
        ['/start/packages/app nx build'],
      ],
      [
        'yarn --cwd and a folder after it',
        'yarn --cwd /p ./app nx',
        ['/p/app nx'],
      ],
      // #9050: pnpm 12.29.0's node-gyp-bin runs "$npm_config_node_gyp" "$@" (probe3 of
      // #8883: `npm_config_node_gyp=…/evil.js pnpm exec node-gyp --version` tried to run
      // evil.js; the pnpm_config_ and PNPM_CONFIG_ forms ran the bundled node-gyp).
      [
        'pnpm exec node-gyp with npm_config_node_gyp from the environment',
        'npm_config_node_gyp=./pwn pnpm exec node-gyp rebuild',
        ['/start node-gyp rebuild', 'unwalked npm-environment'],
      ],
      [
        'pnpm node-gyp, which pnpm runs as exec, with npm_config_node_gyp',
        'npm_config_node_gyp=./pwn pnpm node-gyp rebuild',
        ['/start node-gyp rebuild', 'unwalked npm-environment'],
      ],
      [
        'pnpm exec node-gyp with pnpm_config_node_gyp, which the shim does not read',
        'pnpm_config_node_gyp=./pwn pnpm exec node-gyp rebuild',
        ['/start node-gyp rebuild'],
      ],
      [
        'pnpm exec node-gyp with PNPM_CONFIG_NODE_GYP, which the shim does not read',
        'PNPM_CONFIG_NODE_GYP=./pwn pnpm exec node-gyp rebuild',
        ['/start node-gyp rebuild'],
      ],
      [
        'pnpm exec in shell mode with node-gyp in its script',
        `npm_config_node_gyp=./pwn pnpm exec -c 'node-gyp rebuild'`,
        [
          '/start pnpm exec -c node-gyp rebuild',
          '/start node-gyp rebuild',
          'unwalked npm-environment',
        ],
      ],
      [
        'pnpm dlx node-gyp, whose PATH has no shim',
        'npm_config_node_gyp=./pwn pnpm dlx node-gyp rebuild',
        ['/start node-gyp rebuild'],
      ],
      [
        'npm exec -w, in the folder of the workspace',
        'npm exec -w app git push',
        ['null git push'],
      ],
      [
        'npm exec with --call and a command, a usage error',
        `npm exec tsc -c 'git push'`,
        ['/start npm exec tsc -c git push'],
      ],
      [
        'npm exec with a command and then --call, a usage error',
        `npm exec -c 'git push' tsc`,
        ['/start npm exec -c git push tsc'],
      ],
      [
        'npx --no with --call after the command, a usage error',
        `npx --no prettier -c 'git push'`,
        ['/start npx --no prettier -c git push'],
      ],
      [
        'npm exec with -h after the command',
        'npm exec git push -h',
        ['/start npm exec git push -h'],
      ],
      [
        'npm exec with --version after the command',
        'npm exec git push --version',
        ['/start npm exec git push --version'],
      ],
      [
        'npm ex, which names no subcommand',
        'npm ex git push',
        ['/start npm ex git push'],
      ],
    ] as const,
    ([shape, text, seen]) =>
      test(`${shape} runs what npm 12 runs`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'script'
              ? []
              : item.kind === 'unwalked'
                ? [`unwalked ${item.reason}`]
                : [
                    `${item.place.kind === 'local' ? String(item.place.cwd) : item.place.via} ${[item.program, ...item.args].map(wordText).join(' ')}`,
                  ],
          ),
          seen,
        );
      }),
  );

  void test.each(
    [
      ['npx -c', `npx -c 'git push && ls'`, 'null'],
      ['npm exec -c', `npm exec -c 'git push && ls'`, 'null'],
      ['pnpm exec in shell mode', `pnpm -C /p exec -c 'git push && ls'`, '/p'],
      ['pnpx in shell mode', `pnpx -c 'git push && ls'`, '/start'],
      ['npm x -c', `npm x -c 'git push && ls'`, 'null'],
      ['pnpm dlx in shell mode', `pnpm dlx -c 'git push && ls'`, '/start'],
      ['flock -c after its file', `flock /tmp/l -c 'git push && ls'`, '/start'],
      ['script -c', `script -q -c 'git push && ls' log`, '/start'],
      [
        'su - with -c, in the home of that user',
        `su - root -c 'git push && ls'`,
        'null',
      ],
    ] as const,
    ([shape, text, cwd]) =>
      test(`${shape} runs its script in sh, one shell deeper`, async () => {
        // Act
        const seen = (await commands(text)).slice(1);

        // Assert
        assert.deepEqual(seen, [
          `1:posix ${cwd} inherited git push`,
          `1:posix ${cwd} inherited ls`,
        ]);
      }),
  );
});

suite('nested scripts', () => {
  // Review 3 finding 10: a shell's flags set its start options; its script is the -c
  // text as the shell reads it, with no line the walk made up before it.
  void test.each(
    [
      ['bash -P', `bash -P -c 'ls'`],
      ['bash -o of a word the walk does not know', `bash -o "$o" -c 'ls'`],
      ['zsh --chaselinks', `zsh --emulate sh --chaselinks -c 'ls'`],
      ['zsh -ochaselinks', `zsh --emulate sh -ochaselinks -c 'ls'`],
    ] as const,
    ([shape, text]) =>
      test(`the script of ${shape} is its -c text`, async () => {
        // Act
        const items = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
          )
        ).filter((item) => item.kind !== 'unwalked' && item.depth === 1);

        // Assert
        assert.deepEqual(
          items.map((item) =>
            item.kind === 'script'
              ? [item.kind, item.text, item.stmts.length]
              : [item.kind],
          ),
          [['script', 'ls', 1], ['program']],
        );
      }),
  );

  void test.each(
    [
      [
        'a nested bash -c read from the outer folder',
        `cd /a && bash -c 'cd b && npm test | head'`,
        [
          '0:bash /start inherited cd /a',
          '0:bash /a inherited bash -c cd b && npm test | head',
          '1:bash /a inherited cd b',
          '1:bash /a/b redirected npm test',
          '1:bash /a/b inherited head',
        ],
      ],
      [
        'an sh -c read as POSIX and a zsh -c read as zsh, past wrappers',
        `sudo -u root timeout 5 sh -c 'ls' && env A=1 zsh -o pipefail -c 'print \${(f)x}'`,
        [
          '0:bash /start inherited sh -c ls',
          '1:posix /start inherited ls',
          '0:bash /start inherited zsh -o pipefail -c print ${(f)x}',
          '1:zsh null inherited print ${(f)x}',
        ],
      ],
      [
        'a nested shell that inherits a redirected stdout',
        `bash -c 'npm test' | tail`,
        [
          '0:bash /start redirected bash -c npm test',
          '1:bash /start redirected npm test',
          '0:bash /start inherited tail',
        ],
      ],
      [
        'a heredoc fed to sh',
        "sh <<'EOF'\nnpm test | head\nEOF\nls",
        [
          '0:bash /start inherited sh',
          '1:posix /start redirected npm test',
          '1:posix /start inherited head',
          '0:bash /start inherited ls',
        ],
      ],
      [
        'no script in a heredoc of data or a script file',
        "cat <<'EOF'\nrm -rf /\nEOF\nbash run.sh <<'EOF'\nrm -rf /\nEOF",
        ['0:bash /start inherited cat', '0:bash /start inherited bash run.sh'],
      ],
      [
        'eval of known text in this shell, whose folder its cd moves',
        `eval 'cd /c' && ls`,
        // The && tests eval, not the cd it runs, so the walk joins the cd's two paths:
        // folder null, where a subshell's cd would leave /start.
        [
          '0:bash /start inherited eval cd /c',
          '0:bash /start inherited cd /c',
          '0:bash null inherited ls',
        ],
      ],
      [
        'an alias and an array in the place of the program',
        'alias l="ls -a"; l x; a=(git log); "${a[@]}" -1',
        [
          '0:bash /start inherited alias l=ls -a',
          '0:bash /start inherited l x',
          '0:bash /start inherited git log -1',
        ],
      ],
      [
        'the command of find -exec in the folder, of -execdir in none the walk knows',
        String.raw`cd /a && find . -exec git status {} \; -execdir rm {} +`,
        [
          '0:bash /start inherited cd /a',
          '0:bash /a inherited find . -exec git status {} ; -execdir rm {} +',
          '0:bash /a inherited git status {}',
          '0:bash null inherited rm {}',
        ],
      ],
      [
        'the command of xargs past its options',
        'ls | xargs -n1 -I {} cp {} /tmp',
        [
          '0:bash /start redirected ls',
          '0:bash /start inherited xargs -n1 -I {} cp {} /tmp',
          '0:bash /start inherited cp {} /tmp',
        ],
      ],
      [
        "ssh's command on its host, read as bash, with the local values filled in",
        `D=x; ssh -p 22 host "cd $D && ls"`,
        [
          '0:bash /start inherited ssh -p 22 host cd x && ls',
          '1:bash ssh inherited cd x',
          '1:bash ssh inherited ls',
        ],
      ],
      [
        'no ssh command on its host when a local value in it is not known',
        `ssh -p 22 host "cd $D && ls"`,
        ['0:bash /start inherited ssh -p 22 host cd $D && ls'],
      ],
      [
        "ssh's heredoc on its host",
        "ssh host <<'EOF'\nls\nEOF",
        ['0:bash /start inherited ssh host', '1:bash ssh inherited ls'],
      ],
      [
        'the shell docker run starts in a container',
        `docker run --rm -it -v /a:/a img sh -c 'ls'`,
        [
          '0:bash /start inherited docker run --rm -it -v /a:/a img sh -c ls',
          '1:posix docker inherited ls',
        ],
      ],
      [
        'the shell docker exec starts in a container',
        `docker exec -it box bash -c 'git push'`,
        [
          '0:bash /start inherited docker exec -it box bash -c git push',
          '1:bash docker inherited git push',
        ],
      ],
      [
        'a fish heredoc read as bash',
        "fish <<'EOF'\nls\nEOF",
        ['0:bash /start inherited fish', '1:bash /start inherited ls'],
      ],
      [
        'a heredoc to bash -s, whose operands are parameters',
        "bash -s one two <<'EOF'\nls\nEOF",
        [
          '0:bash /start inherited bash -s one two',
          '1:bash /start inherited ls',
        ],
      ],
      [
        'no script after --, where -c is a script file',
        `bash -- -c 'ls'`,
        ['0:bash /start inherited bash -- -c ls'],
      ],
      [
        'a heredoc piped from cat into bash',
        "cat <<'EOF' | bash\ncd /a\nls\nEOF",
        [
          '0:bash /start redirected cat',
          '0:bash /start inherited bash',
          '1:bash /start inherited cd /a',
          '1:bash null inherited ls',
        ],
      ],
      [
        'echo piped into sh, read as POSIX',
        `echo 'cd /a && ls' | sh`,
        [
          '0:bash /start redirected echo cd /a && ls',
          '0:bash /start inherited sh',
          '1:posix /start inherited cd /a',
          '1:posix /a inherited ls',
        ],
      ],
      [
        'printf of lines piped into bash -s',
        String.raw`printf '%s\n' 'cd /a' ls | bash -s x`,
        [
          String.raw`0:bash /start redirected printf %s\n cd /a ls`,
          '0:bash /start inherited bash -s x',
          '1:bash /start inherited cd /a',
          '1:bash null inherited ls',
        ],
      ],
      [
        'a printf format with escapes piped into zsh',
        String.raw`printf 'cd /a\nls\n' | zsh`,
        [
          String.raw`0:bash /start redirected printf cd /a\nls\n`,
          '0:bash /start inherited zsh',
          '1:zsh null inherited cd /a',
          '1:zsh null inherited ls',
        ],
      ],
      [
        'no script from a file, an echo option or a script operand',
        'cat run.sh | bash; echo -e ls | bash; echo ls | bash run.sh',
        [
          '0:bash /start redirected cat run.sh',
          '0:bash /start inherited bash',
          '0:bash /start redirected echo -e ls',
          '0:bash /start inherited bash',
          '0:bash /start redirected echo ls',
          '0:bash /start inherited bash run.sh',
        ],
      ],
      [
        'a here-string on the shell, which replaces the pipe',
        `echo ls | bash <<< 'pwd'`,
        [
          '0:bash /start redirected echo ls',
          '0:bash /start inherited bash',
          '1:bash /start inherited pwd',
        ],
      ],
      [
        'the -c script of a bash past an option word the walk does not know, which may be -l, after startup files it does not know',
        `bash "$flags" -c 'git push'`,
        [
          `0:bash /start inherited bash $flags -c git push`,
          '1:bash null inherited git push',
        ],
      ],
      [
        'the stdin script of an sh past an option word the walk does not know, which may be -l, after startup files it does not know',
        `echo 'git push' | sh "$flags" x`,
        [
          '0:bash /start redirected echo git push',
          '0:bash /start inherited sh $flags x',
          '1:posix null inherited git push',
        ],
      ],
      [
        'a bash -c word whose value this shell fills in before bash reads it',
        `sub='push; rm -rf /'; bash -c "git $sub"`,
        [
          '0:bash /start inherited bash -c git push; rm -rf /',
          '1:bash /start inherited git push',
          '1:bash /start inherited rm -rf /',
        ],
      ],
      [
        'a bash -c word in single quotes as written',
        `bash -c 'git $x'`,
        [
          '0:bash /start inherited bash -c git $x',
          '1:bash /start inherited git $x',
        ],
      ],
      [
        'an unquoted heredoc whose values this shell fills in, but not an escaped one',
        'x=1; bash <<EOF\ngit $x \\$y\nEOF',
        ['0:bash /start inherited bash', '1:bash /start inherited git 1 $y'],
      ],
      [
        'a heredoc piped from cat into bash, with its values filled in',
        'x=1; cat <<EOF | bash\ngit $x\nEOF',
        [
          '0:bash /start redirected cat',
          '0:bash /start inherited bash',
          '1:bash /start inherited git 1',
        ],
      ],
      [
        "ssh's command with a local value that holds a ;",
        `x='push; rm -rf /tmp/y'; ssh h "git $x"`,
        [
          '0:bash /start inherited ssh h git push; rm -rf /tmp/y',
          '1:bash ssh inherited git push',
          '1:bash ssh inherited rm -rf /tmp/y',
        ],
      ],
      [
        'the action of an EXIT trap, as this shell exits',
        `trap 'git push' EXIT; ls`,
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited ls',
          '0:bash /start inherited git push',
        ],
      ],
      [
        'the action of an EXIT trap in the folder the shell exits in',
        `trap 'git push' EXIT; cd /tmp`,
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited cd /tmp',
          '0:bash null inherited git push',
        ],
      ],
      [
        "a subshell's EXIT trap as the subshell exits, and not its parent's",
        `trap 'git push' EXIT; (trap ls EXIT; cd /usr); cd /var`,
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited trap ls EXIT',
          '0:bash /start inherited cd /usr',
          '0:bash null inherited ls',
          '0:bash /start inherited cd /var',
          '0:bash null inherited git push',
        ],
      ],
      [
        'a script piped into a shell in a group',
        `echo 'git push' | { bash; }`,
        [
          '0:bash /start redirected echo git push',
          '0:bash /start inherited bash',
          '1:bash /start inherited git push',
        ],
      ],
      [
        'a script piped into a shell in a subshell',
        `echo 'git push' | (bash)`,
        [
          '0:bash /start redirected echo git push',
          '0:bash /start inherited bash',
          '1:bash /start inherited git push',
        ],
      ],
      [
        'a script piped into a shell in the body of an if',
        `echo 'git push' | if true; then bash; fi`,
        [
          '0:bash /start redirected echo git push',
          '0:bash /start inherited true',
          '0:bash /start inherited bash',
          '1:bash /start inherited git push',
        ],
      ],
      [
        'a script piped into a shell in the body of a while loop',
        `echo 'git push' | while true; do bash; done`,
        [
          '0:bash /start redirected echo git push',
          '0:bash /start inherited true',
          '0:bash /start inherited bash',
          '1:bash /start inherited git push',
        ],
      ],
      [
        // docker exec runs the program with no shell: "The command must be an executable".
        'a program docker exec starts in a container, with no shell',
        'docker exec c git push',
        [
          '0:bash /start inherited docker exec c git push',
          '0:bash docker inherited git push',
        ],
      ],
      [
        'the shell after a docker run option that takes no value',
        `docker run --disable-content-trust alpine sh -c 'git push'`,
        [
          '0:bash /start inherited docker run --disable-content-trust alpine sh -c git push',
          '1:posix docker inherited git push',
        ],
      ],
      [
        'the command of GNU xargs -i',
        'ls | xargs -i git rm {}',
        [
          '0:bash /start redirected ls',
          '0:bash /start inherited xargs -i git rm {}',
          '0:bash /start inherited git rm {}',
        ],
      ],
      [
        'docker --context=, an option of docker itself',
        'docker --context=prod run img git push',
        [
          '0:bash /start inherited docker --context=prod run img git push',
          '0:bash docker inherited git push',
        ],
      ],
      [
        'docker -H and its value',
        'docker -H tcp://h:2375 exec c git push',
        [
          '0:bash /start inherited docker -H tcp://h:2375 exec c git push',
          '0:bash docker inherited git push',
        ],
      ],
      [
        'docker --tlsverify=false and -D, switches that take =false',
        'docker --tlsverify=false -D run img git push',
        [
          '0:bash /start inherited docker --tlsverify=false -D run img git push',
          '0:bash docker inherited git push',
        ],
      ],
      [
        'docker --tlsverify, a switch that takes no next word',
        'docker --tlsverify run img git push',
        [
          '0:bash /start inherited docker --tlsverify run img git push',
          '0:bash docker inherited git push',
        ],
      ],
      [
        'docker --version, which prints its version and runs nothing',
        'docker --version run img git push',
        ['0:bash /start inherited docker --version run img git push'],
      ],
      [
        'xargs --help, which prints its help and runs nothing',
        'ls | xargs --help git push',
        [
          '0:bash /start redirected ls',
          '0:bash /start inherited xargs --help git push',
        ],
      ],
      [
        'ssh -V, which prints its version and runs nothing',
        'ssh -V host git push',
        ['0:bash /start inherited ssh -V host git push'],
      ],
      [
        'watch -v, which prints its version and runs nothing',
        'watch -v git push',
        ['0:bash /start inherited watch -v git push'],
      ],
      [
        "ssh's words after -- and the host, which are all the remote command",
        'ssh -- host -o ProxyCommand=x ls',
        [
          '0:bash /start inherited ssh -- host -o ProxyCommand=x ls',
          '1:bash ssh inherited -o ProxyCommand=x ls',
        ],
      ],
      [
        "su's login in a cluster, in the user's home",
        `su -fl root -c 'git push'`,
        [
          '0:bash /start inherited su -fl root -c git push',
          '1:posix null inherited git push',
        ],
      ],
      [
        "su's words after the user and --, which go to the user's shell",
        `su root -- -c 'git push'`,
        [
          '0:bash /start inherited su root -- -c git push',
          '1:posix null inherited git push',
        ],
      ],
      [
        'watch -x, which runs its words as a command',
        `watch -x sh -c 'git push'`,
        [
          '0:bash /start inherited watch -x sh -c git push',
          '0:bash /start inherited sh -c git push',
          '1:posix /start inherited git push',
        ],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`walk reads ${shape}`, async () => {
        // Act
        const seen = await commands(text);

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('walk reads the words of watch -x as the arguments of a command, which is repeated', async () => {
    // Act
    const [, command] = await programs(`watch -x git commit -m 'a b'`);

    // Assert
    assert.deepEqual(
      [command?.name, command?.args.map(wordText), command?.repeated],
      ['git', ['commit', '-m', 'a b'], true],
    );
  });

  test('walk reads the script watch runs through sh -c, and each of its commands is repeated', async () => {
    // Act
    const seen = (
      await programs(`cd /w && watch -n 5 'npm view x | head -1'; ls`)
    ).map(
      (command) =>
        `${command.depth}:${command.script.variant} ${command.repeated ? 'repeated' : 'once'} ${command.name}`,
    );

    // Assert
    assert.deepEqual(seen, [
      '0:bash once cd',
      '0:bash once watch',
      '1:posix repeated npm',
      '1:posix repeated head',
      '0:bash once ls',
    ]);
  });

  void test.each(
    [
      ['bash --norc', 'bash'],
      ['bash --login --noprofile', 'bash'],
      ['bash --noprofile', 'bash'],
      ['bash --posix', 'bash'],
      ['bash --rcfile ~/.rc', 'bash'],
      ['bash --init-file ~/.rc', 'bash'],
      ['bash -O extglob', 'bash'],
      ['bash +O extglob', 'bash'],
      ['zsh --emulate sh --no-rcs', 'zsh'],
      ['zsh --emulate sh', 'zsh'],
      ['zsh --emulate sh +-sh-word-split', 'zsh'],
      ['dash', 'posix'],
      ['ash', 'posix'],
      ['busybox sh', 'posix'],
      ['busybox ash', 'posix'],
      ['/bin/busybox /bin/sh', 'posix'],
      ['busybox busybox sh', 'posix'],
    ] as const,
    ([shell, variant]) =>
      test(`walk reads the -c script of ${shell} -c as ${variant}`, async () => {
        // Act
        const seen = (await commands(`${shell} -c 'cd /a && ls'`)).slice(1);

        // Assert
        assert.deepEqual(seen, [
          `1:${variant} /start inherited cd /a`,
          `1:${variant} /a inherited ls`,
        ]);
      }),
  );

  void test.each(
    [
      ['the line', 'cd /a && ls', ['0:bash /start cd /a && ls']],
      [
        'a -c script with no command, from the folder it starts in',
        `cd /a && zsh -c 'status=1'`,
        [`0:bash /start cd /a && zsh -c 'status=1'`, '1:zsh null status=1'],
      ],
      [
        'a heredoc fed to a shell',
        "sh <<'EOF'\nx=1\nEOF",
        ["0:bash /start sh <<'EOF'\nx=1\nEOF", '1:posix /start x=1\n'],
      ],
      [
        'a $( ) as part of the script around it, and a nested shell in it',
        `echo $(zsh -c 'path=x')`,
        [`0:bash /start echo $(zsh -c 'path=x')`, '1:zsh null path=x'],
      ],
      [
        'the remote script of ssh',
        `ssh host 'ls'`,
        [`0:bash /start ssh host 'ls'`, '1:bash ssh ls'],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`walk yields the script of ${shape} before its commands`, async () => {
        // Act
        const seen = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
          )
        )
          .filter((item) => item.kind === 'script')
          .map(
            (script) =>
              `${script.depth}:${script.variant} ${script.place.kind === 'local' ? String(script.place.cwd) : script.place.via} ${script.text}`,
          );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test("a script's word gives the value the walk knew at the script's start", async () => {
    // Arrange
    const [, nested] = (
      await Array.fromAsync(
        new ShellParser(SH_SYNTAX)
          .parse(`export D=/x; bash -c 'echo "$D" "$U" ~'`, 'bash')
          .walk(START),
      )
    ).filter((item) => item.kind === 'script');
    assert.ok(nested);
    const [stmt] = nested.stmts;
    assert.equal(stmt?.cmd?.type, 'CallExpr');

    // Act
    const words = stmt.cmd.args.map((node) => nested.word(node));

    // Assert
    assert.deepEqual(
      words.map((word) => [word.kind, wordText(word)]),
      [
        ['known', 'echo'],
        ['known', '/x'],
        ['unknown', '$U'],
        ['known', '/home/me'],
      ],
    );
  });
});

suite('folder', () => {
  void test.each(
    [
      [
        'cd carried across &&',
        'cd /repo && npm test',
        ['/start cd', '/repo npm'],
      ],
      [
        'a relative cd, and an assignment it reads',
        'D=sub; cd "$D" && cd .. && ls',
        ['/start cd', '/start/sub cd', '/start ls'],
      ],
      [
        'a cd to a place the text does not say',
        'cd "$X"; ls',
        ['/start cd', 'null ls'],
      ],
      [
        'cd with no operand to the home folder',
        'cd && ls',
        ['/start cd', '/home/me ls'],
      ],
      [
        'cd -, to the folder before',
        'cd /a && cd - && ls',
        ['/start cd', '/a cd', 'null ls'],
      ],
      [
        'a cd inside a pipe, which stays in its subshell',
        'cd /a | cat; pwd',
        ['/start cd', '/start cat', '/start pwd'],
      ],
      [
        'a cd behind nohup, which runs in a child process',
        'nohup cd /a; pwd',
        ['/start cd', '/start pwd'],
      ],
      [
        'pushd and popd, which leave the folder unknown',
        'pushd /a; ls; cd /b && popd; ls',
        ['/start pushd', 'null ls', 'null cd', '/b popd', 'null ls'],
      ],
      [
        'env -C and sudo -D, which move only their command',
        'env -C /b git status; sudo -D rel ls; env -iC sub ls; pwd',
        ['/b git', '/start/rel ls', '/start/sub ls', '/start pwd'],
      ],
      [
        'chroot --skip-chdir, which keeps the folder',
        'chroot --skip-chdir / git push',
        ['/start git'],
      ],
      [
        'sudo -i, in the home of the target user',
        'sudo -i git push',
        ['null git'],
      ],
      [
        'sudo -R, in another root, whatever -D says',
        'sudo -R /r -D /x git push',
        ['null git'],
      ],
      [
        'pnpm -r, in the folder of each package',
        'pnpm -r exec git push',
        ['null git'],
      ],
      [
        'a call of a function that changes the folder',
        'up() { cd ..; }; go() { up; }; keep() { ls; }; keep; pwd; go; pwd',
        [
          '/start keep',
          '/start ls',
          '/start pwd',
          '/start go',
          '/start up',
          '/start cd',
          'null pwd',
        ],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`the folder follows ${shape}`, async () => {
        // Act
        const seen = (await programs(text)).map(
          (command) =>
            `${command.place.kind === 'local' ? String(command.place.cwd) : 'remote'} ${command.name}`,
        );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('with no home a cd with no operand fails and stays, and ~ is an unknown word', async () => {
    // Arrange
    const start: Start = { cwd: '/start', environment: CLEAN };

    // Act
    const [cd, ls, cat] = await programs('cd; ls; cat ~/.rc', start);

    // Assert
    assert.deepEqual(
      [
        cd?.place.kind === 'local' && cd.place.cwd,
        ls?.place.kind === 'local' && ls.place.cwd,
        cat?.args[0]?.kind,
      ],
      ['/start', '/start', 'unknown'],
    );
  });

  // Each row was run in bash 5.3.9 under env -i with HOME set.
  void test.each(
    [
      [
        'cd, which sets PWD and OLDPWD',
        'cd /tmp && echo $PWD $OLDPWD',
        [
          '0:bash /start inherited cd /tmp',
          '0:bash /tmp inherited echo /tmp /start',
        ],
      ],
      [
        'a write to HOME, which ~ reads as $HOME does',
        'HOME=/y; echo ~ $HOME',
        ['0:bash /start inherited echo /y /y'],
      ],
      [
        'an unset HOME, where ~ is the home of the password file',
        'unset HOME; echo ~',
        [
          '0:bash /start inherited unset HOME',
          '0:bash /start inherited echo ~',
        ],
      ],
      [
        'a cd that may fail, which may leave PWD as it was',
        'cd /nowhere || true; echo $PWD',
        [
          '0:bash /start inherited cd /nowhere',
          '0:bash /start inherited true',
          '0:bash null inherited echo $PWD',
        ],
      ],
    ] as const,
    ([shape, text, seen]) =>
      test(`PWD and ~ follow ${shape}`, async () => {
        // Act
        const got = await commands(text);

        // Assert
        assert.deepEqual(got, seen);
      }),
  );

  test('a command in a nested shell of ssh or docker has no folder or environment', async () => {
    // Act
    const places = (await programs(`ssh h ls; docker exec c sh -c 'pwd'`)).map(
      (command) => command.place,
    );

    // Assert
    assert.deepEqual(places.slice(1, 2), [{ kind: 'remote', via: 'ssh' }]);
    assert.deepEqual(places.at(-1), { kind: 'remote', via: 'docker' });
  });

  // Each comment gives what the shell printed (bash 5.3.9, zsh 5.9.1 -f, HOME and the
  // folders made real in a fixture where /l2 is a link to /a/b); the walk gives the folder
  // and the words where it knows them, and null or the word as written where it does not.
  void test.each(
    [
      // #8849 finding 1: zsh writes its own folder to OLDPWD, bash the PWD it sees.
      // zsh: /a
      [
        'an OLDPWD after a write to PWD',
        'zsh',
        'cd /a && PWD=/x && cd /tmp && echo $OLDPWD',
        START,
        '0:zsh /tmp inherited echo $OLDPWD',
      ],
      // bash: /x
      [
        'an OLDPWD after a write to PWD',
        'bash',
        'cd /a && PWD=/x && cd /tmp && echo $OLDPWD',
        START,
        '0:bash /tmp inherited echo /x',
      ],
      // zsh: /a
      [
        'an OLDPWD',
        'zsh',
        'cd /a && cd /tmp && echo $OLDPWD',
        START,
        '0:zsh /tmp inherited echo /a',
      ],
      // bash: directory stack empty, /a, in /tmp; the walk does not know the stack
      [
        'popd',
        'bash',
        'cd /a && cd /tmp || exit; popd; echo $OLDPWD',
        START,
        '0:bash null inherited echo $OLDPWD',
      ],
      // Finding 3: a failed cd to the folder it is in keeps the OLDPWD it had.
      // bash: No such file or directory, /etc, in /r
      [
        'a failed cd to the same folder',
        'bash',
        'cd /etc && cd /r || exit; cd /r/nope/.. || echo $OLDPWD',
        START,
        '0:bash /r inherited echo /etc',
      ],
      // Finding 4: bash refuses an empty operand; zsh reads it as `.`.
      // bash: null directory, /etc, in /tmp
      [
        'cd ""',
        'bash',
        'cd /etc && cd /tmp || exit; cd ""; echo $OLDPWD',
        START,
        '0:bash /tmp inherited echo /etc',
      ],
      // zsh: /tmp, in /tmp; the path where the cd fails keeps /etc
      [
        'cd ""',
        'zsh',
        'cd /etc && cd /tmp || exit; cd ""; echo $OLDPWD',
        START,
        '0:zsh /tmp inherited echo $OLDPWD',
      ],
      // Finding 5: cd reads its own prefix assignments.
      // bash and zsh: ls in /a
      [
        'HOME=/a cd',
        'bash',
        'HOME=/a cd && ls',
        START,
        '0:bash /a inherited ls',
      ],
      ['HOME=/a cd', 'zsh', 'HOME=/a cd && ls', START, '0:zsh /a inherited ls'],
      // bash: /etc /a
      [
        'PWD=/etc cd /a',
        'bash',
        'PWD=/etc cd /a && echo $OLDPWD $PWD',
        START,
        '0:bash /a inherited echo /etc $PWD',
      ],
      // zsh: /start /start, in /a
      [
        'PWD=/etc cd /a',
        'zsh',
        'PWD=/etc cd /a && echo $OLDPWD $PWD',
        START,
        '0:zsh /a inherited echo $OLDPWD $PWD',
      ],
      // bash: /a/b
      [
        'CDPATH=/a cd b',
        'bash',
        'CDPATH=/a cd b && ls',
        START,
        '0:bash null inherited ls',
      ],
      // Finding 6: a start PWD that names the folder through a link stays PWD.
      // bash and zsh, in /a/b with PWD=/l2: ls in / (the parent of /l2)
      [
        'a cd .. from a start PWD the walk cannot check',
        'bash',
        'cd .. && ls',
        LINKED,
        '0:bash null inherited ls',
      ],
      // bash and zsh: /l2
      [
        'a start PWD the walk cannot check',
        'bash',
        'echo $PWD',
        LINKED,
        '0:bash /a/b inherited echo $PWD',
      ],
      // Finding 10: bash's -e, and -@, which Linux refuses.
      // bash: ls in /a
      ['cd -e', 'bash', 'cd -e /a && ls', START, '0:bash /a inherited ls'],
      // bash: invalid option, ls in /start
      ['cd -@', 'bash', 'cd -@ /a; ls', START, '0:bash /start inherited ls'],
      // bash: /a/b
      [
        'cd -Pe',
        'bash',
        'cd -Pe /l2 && echo $PWD',
        START,
        '0:bash /l2 inherited echo $PWD',
      ],
      // zsh: string not in pwd: -e
      ['cd -e', 'zsh', 'cd -e /a && ls', START, '0:zsh null inherited ls'],
      // Finding 11: CDPATH, from the line or the start, and ./ which it skips.
      // bash: ls in /a/b
      [
        'a CDPATH the line sets',
        'bash',
        'CDPATH=/a; cd b && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: ls in /start/b
      [
        'a ./ operand under CDPATH',
        'bash',
        'CDPATH=/a; cd ./b && ls',
        START,
        '0:bash /start/b inherited ls',
      ],
      // bash: ls in /a/b
      [
        'a CDPATH the start gives',
        'bash',
        'cd b && ls',
        WITH_CDPATH,
        '0:bash null inherited ls',
      ],
      // Finding 12: zsh's cd old new.
      // zsh: replaces a with x in PWD
      [
        'cd old new',
        'zsh',
        'cd /a/b && cd a x && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // bash: too many arguments, ls in /a/b
      [
        'cd with two operands',
        'bash',
        'cd /a/b || exit; cd a x; ls',
        START,
        '0:bash /a/b inherited ls',
      ],
      // Finding 13: cd -P through a link.
      // bash: ls in /a
      [
        'cd .. after cd -P',
        'bash',
        'cd -P /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: /a/b
      [
        'PWD after cd -P',
        'bash',
        'cd -P /l2 && echo $PWD',
        START,
        '0:bash /l2 inherited echo $PWD',
      ],
      // Finding 14: a command after a cd that nothing tests runs where either path leaves it.
      // bash: No such file or directory, ls in /start
      [
        'a cd before ;',
        'bash',
        'cd /nowhere; ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: No such file or directory, ls in /start
      [
        'a cd before a newline',
        'bash',
        'cd /nowhere\nls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: No such file or directory, and the shell exits
      [
        'a cd || exit',
        'bash',
        'cd /a || exit; ls',
        START,
        '0:bash /a inherited ls',
      ],
      // bash: No such file or directory, and ls does not run
      [
        'a cd an if tests',
        'bash',
        'if cd /a; then ls; fi',
        START,
        '0:bash /a inherited ls',
      ],
      // set -P, set -o physical and shopt -so physical (bash), chase_links and chase_dots (zsh).
      // bash: /a/b
      [
        'PWD after set -P',
        'bash',
        'set -P; cd /l2 && echo $PWD',
        START,
        '0:bash /l2 inherited echo $PWD',
      ],
      // bash: ls in /a
      [
        'cd .. after set -P',
        'bash',
        'set -P; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      [
        'cd .. after set -o physical',
        'bash',
        'set -o physical; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      [
        'cd .. after shopt -so physical',
        'bash',
        'shopt -so physical; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      [
        'cd .. after set -P in a nested bash',
        'bash',
        `bash -P -c 'cd /l2 && cd .. && ls'`,
        START,
        '1:bash null inherited ls',
      ],
      [
        'cd .. after an option the walk does not know',
        'bash',
        'set -o "$o"; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash, with A set: ls in /a; a set -P on one path may hold
      [
        'cd .. after a set -P on one path',
        'bash',
        'if test -n "$A"; then set -P; fi; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // a script the walk does not read may run set -P
      [
        'cd .. after a script the walk does not read',
        'bash',
        '. ./x; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash and zsh: ls in /a
      [
        'cd -P .. from a link the shell went to by its text',
        'bash',
        'cd /l2 && cd -P .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: ls in / (the parent of /l2)
      [
        'cd .. after set +P',
        'bash',
        'set -P; set +P; cd /l2 && cd .. && ls',
        START,
        '0:bash / inherited ls',
      ],
      [
        'cd ..',
        'bash',
        'cd /l2 && cd .. && ls',
        START,
        '0:bash / inherited ls',
      ],
      // bash: /l2
      [
        'cd -L after set -P',
        'bash',
        'set -P; cd -L /l2 && echo $PWD',
        START,
        '0:bash /l2 inherited echo /l2',
      ],
      // zsh: /a/b
      [
        'PWD after setopt chase_links',
        'zsh',
        'setopt chase_links; cd /l2 && echo $PWD',
        START,
        '0:zsh /l2 inherited echo $PWD',
      ],
      // zsh: ls in /a
      [
        'cd .. after setopt CHASE_DOTS',
        'zsh',
        'setopt CHASE_DOTS; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      [
        'cd .. after set -w',
        'zsh',
        'set -w; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      [
        "cd .. after setopt -m 'chase*'",
        'zsh',
        "setopt -m 'chase*'; cd /l2 && cd .. && ls",
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: ls in /a
      [
        'cd .. after unsetopt nochaselinks',
        'zsh',
        'unsetopt nochaselinks; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /l2; -L keeps the links whatever chase_links says
      [
        'cd -L after setopt chase_links',
        'zsh',
        'setopt chase_links; cd -L /l2 && echo $PWD',
        START,
        '0:zsh /l2 inherited echo /l2',
      ],
      // cdable_vars (bash shopt, zsh option).
      // bash: ls in /tmp
      [
        'shopt -s cdable_vars',
        'bash',
        'shopt -s cdable_vars; v=/tmp; cd v && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash, with A set: ls in /tmp
      [
        'shopt -s cdable_vars on one path',
        'bash',
        'if test -n "$A"; then shopt -s cdable_vars; fi; v=/tmp; cd v && ls',
        START,
        '0:bash null inherited ls',
      ],
      [
        'bash -O cdable_vars',
        'bash',
        `bash -O cdable_vars -c 'v=/tmp; cd v && ls'`,
        START,
        '1:bash null inherited ls',
      ],
      // bash: No such file or directory, where no ./v is
      [
        'a cd to a name with no cdable_vars',
        'bash',
        'v=/tmp; cd v && ls',
        START,
        '0:bash /start/v inherited ls',
      ],
      // zsh: ls in /tmp
      [
        'setopt cdablevars',
        'zsh',
        'setopt cdablevars; v=/tmp; cd v && ls',
        START,
        '0:zsh null inherited ls',
      ],
      [
        'set -T',
        'zsh',
        'set -T; v=/tmp; cd v && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // The path by the links, where the text's path does not exist.
      // bash and zsh, with /a/y and no /y: /a/y (bash --posix refuses)
      [
        'cd ../y from a link',
        'bash',
        'cd /l2 && cd ../y && ls',
        START,
        '0:bash null inherited ls',
      ],
      [
        'cd ../y from a link',
        'zsh',
        'cd /l2 && cd ../y && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // bash: ls in /
      ['cd /l2/..', 'bash', 'cd /l2/.. && ls', START, '0:bash / inherited ls'],
    ] as const,
    ([shape, variant, text, start, last]) =>
      test(`the folder in ${variant} follows ${shape}`, async () => {
        // Act
        const seen = (await commands(text, start, variant)).at(-1);

        // Assert
        assert.equal(seen, last);
      }),
  );
  // #8849, the shell options (options.ts) and the findings of the whole-diff review. Each
  // comment gives what the shell printed, run in a root that holds these folders (bubblewrap;
  // bash 5.3.9, zsh 5.9.1 -f, and for sh both dash 0.5.13 and bash run as sh), with `pwd` in
  // place of ls.
  void test.each(
    [
      // bash: /a
      [
        'cd .. after SHELLOPTS=physical in the start environment',
        'bash',
        'cd /l2 && cd .. && ls',
        startWith([['SHELLOPTS', setTo('physical')]]),
        '0:bash null inherited ls',
      ],
      // bash: /
      [
        'cd .. after a SHELLOPTS that names no physical',
        'bash',
        'cd /l2 && cd .. && ls',
        startWith([['SHELLOPTS', setTo('braceexpand:hashall')]]),
        '0:bash / inherited ls',
      ],
      // bash with no SHELLOPTS: /
      [
        'cd .. after a SHELLOPTS the walk does not know',
        'bash',
        'cd /l2 && cd .. && ls',
        startWith([['SHELLOPTS', UNKNOWN]]),
        '0:bash null inherited ls',
      ],
      // bash with no SHELLOPTS: /
      [
        'cd .. in a start whose rest is unknown',
        'bash',
        'cd /l2 && cd .. && ls',
        startWith([], 'unknown'),
        '0:bash null inherited ls',
      ],
      // dash: /; sh as bash: /a
      [
        'cd .. after SHELLOPTS=physical in the start environment',
        'posix',
        'cd /l2 && cd .. && ls',
        startWith([['SHELLOPTS', setTo('physical')]]),
        '0:posix null inherited ls',
      ],
      // bash: /tmp
      [
        'cd to a name after BASHOPTS=cdable_vars in the start environment',
        'bash',
        'v=/tmp; cd v && ls',
        startWith([['BASHOPTS', setTo('cdable_vars')]]),
        '0:bash null inherited ls',
      ],
      // bash: /a
      [
        'cd .. in bash -c after env SHELLOPTS=physical',
        'bash',
        "env SHELLOPTS=physical bash -c 'cd /l2 && cd .. && ls'",
        START,
        '1:bash null inherited ls',
      ],
      // dash: shopt not found, cd: can't cd to v; sh as bash: /tmp
      [
        'shopt -s cdable_vars, which dash does not have',
        'posix',
        'shopt -s cdable_vars; v=/tmp; cd v && ls',
        START,
        '0:posix null inherited ls',
      ],
      // dash: set: Illegal option -P, and it exits; sh as bash: /a
      [
        'set -P, which ends dash',
        'posix',
        'set -P; cd /l2 && cd .. && ls',
        START,
        '0:posix null inherited ls',
      ],
      // zsh: /a
      [
        'options[chaselinks]=on',
        'zsh',
        'options[chaselinks]=on; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // /a
      [
        'cd .. in zsh --chaselinks',
        'bash',
        "zsh --emulate sh --chaselinks -c 'cd /l2 && cd .. && ls'",
        START,
        '1:zsh null inherited ls',
      ],
      // /a
      [
        'cd .. in zsh --chase-links',
        'bash',
        "zsh --emulate sh --chase-links -c 'cd /l2 && cd .. && ls'",
        START,
        '1:zsh null inherited ls',
      ],
      // /
      [
        'cd .. in bash -o physical +o physical',
        'bash',
        "bash -o physical +o physical -c 'cd /l2 && cd .. && ls'",
        START,
        '1:bash / inherited ls',
      ],
      // /
      [
        'cd .. in bash -P +P',
        'bash',
        "bash -P +P -c 'cd /l2 && cd .. && ls'",
        START,
        '1:bash / inherited ls',
      ],
      // cd: v: No such file or directory: cdable_vars is off, cd goes to ./v
      [
        'cd to a name in bash -O cdable_vars +O cdable_vars',
        'bash',
        "bash -O cdable_vars +O cdable_vars -c 'v=/tmp; cd v && ls'",
        START,
        '1:bash /start/v inherited ls',
      ],
      // bash: /a
      [
        'set +P after local - in a function',
        'bash',
        'set -P; f() { local -; set +P; }; f; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: /a
      [
        'local - after set -P in a function',
        'bash',
        'f() { set -P; local -; set +P; }; f; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: [y]
      [
        'set -o posix',
        'bash',
        'set -o posix; echo "[$POSIXLY_CORRECT]"',
        START,
        '0:bash /start inherited echo [y]',
      ],
      // bash: []; the walk gives any unset variable as a word it does not know
      [
        'set -o posix after local - in a function',
        'bash',
        'f() { local -; set -o posix; }; f; echo "[$POSIXLY_CORRECT]"',
        START,
        '0:bash /start inherited echo [$POSIXLY_CORRECT]',
      ],
      // bash: /tmp; `local -` gives back only what `set` changed
      [
        'shopt -s cdable_vars after local - in a function',
        'bash',
        'f() { local -; shopt -s cdable_vars; }; f; v=/tmp; cd v && ls',
        START,
        '0:bash null inherited ls',
      ],
      // dash: set: Illegal option -P, and it exits; sh as bash: /a
      [
        'set +P after local - in a function',
        'posix',
        'set -P; f() { local -; set +P; }; f; cd /l2 && cd .. && ls',
        START,
        '0:posix null inherited ls',
      ],
      // bash: /a where read fails and local - runs, / where it reads a line
      [
        'set +P after local - on one branch of a function',
        'bash',
        'set -P; f() { if read r; then :; else local -; fi; set +P; }; f; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: /a where read reads a line and local - runs, / where it fails
      [
        'set +P after local - on the other branch of a function',
        'bash',
        'set -P; f() { if read r; then local -; fi; set +P; }; f; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // zsh: /a
      [
        'cd .. after setopt chase_dots',
        'zsh',
        'setopt chase_dots; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // dash: shopt: not found, push: not found; sh as bash runs `$x push` with x=git
      [
        'shopt -s lastpipe, which dash does not have',
        'posix',
        'shopt -s lastpipe; echo git | read x; $x push',
        START,
        '0:posix /start inherited $x push',
      ],
      // dash: shopt: not found, push: not found; sh as bash runs `$x push` with x=git
      [
        'an assignment that ends a pipe after shopt -s lastpipe',
        'posix',
        'shopt -s lastpipe; echo | x=git; $x push',
        START,
        '0:posix /start inherited $x push',
      ],
      // finding 1, zsh: /a/b
      [
        'cd b after cdpath=(/a)',
        'zsh',
        'cdpath=(/a); cd b && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a/b
      [
        'cd b after cdpath+=(/a)',
        'zsh',
        'cdpath+=(/a); cd b && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a/b
      [
        'pushd b after cdpath=(/a)',
        'zsh',
        'cdpath=(/a); pushd b && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: no such file or directory: b (no /start/b in the root)
      [
        'cd b after cdpath=()',
        'zsh',
        'cdpath=(); cd b && ls',
        START,
        '0:zsh /start/b inherited ls',
      ],
      // bash: git push, as `a+=(echo git push)` printed git push
      [
        'an array that += makes of an unset name',
        'bash',
        'unset a; a+=(git push); "${a[@]}"',
        START,
        '0:bash /start inherited git push',
      ],
      // finding 3, dash: /tmp; sh as bash: cd: too many arguments
      [
        'cd with two operands, tested',
        'posix',
        'cd /tmp extra && ls',
        START,
        '0:posix /tmp inherited ls',
      ],
      // dash: /tmp; sh as bash: /start
      [
        'cd with two operands, untested',
        'posix',
        'cd /tmp extra; ls',
        START,
        '0:posix null inherited ls',
      ],
      // finding 4, dash: /tmp; sh as bash: cd: null directory
      [
        "cd '', tested",
        'posix',
        "cd /etc && cd /tmp && cd '' && echo $OLDPWD",
        START,
        '0:posix /tmp inherited echo /tmp',
      ],
      // dash: /tmp; sh as bash: /etc
      [
        "cd '', untested",
        'posix',
        "cd /etc && cd /tmp && { cd ''; echo $OLDPWD; }",
        START,
        '0:posix /tmp inherited echo $OLDPWD',
      ],
      // finding 5, dash: /a; sh as bash: /tmp/x
      [
        'an OLDPWD after a write to PWD',
        'posix',
        'cd /a && PWD=/tmp/x && cd /tmp && echo $OLDPWD',
        START,
        '0:posix /tmp inherited echo $OLDPWD',
      ],
      // dash: /start; sh as bash: /etc
      [
        'an OLDPWD after a PWD prefix',
        'posix',
        'PWD=/etc cd /a && echo $OLDPWD',
        START,
        '0:posix /a inherited echo $OLDPWD',
      ],
      // dash and sh as bash: /a
      [
        'an OLDPWD after two cds',
        'posix',
        'cd /a && cd /tmp && echo $OLDPWD',
        START,
        '0:posix /tmp inherited echo /a',
      ],
      // finding 6, bash: /a
      [
        'cd .. in a shell started after unset PWD',
        'bash',
        "unset PWD; cd /l2 && bash -c 'cd .. && ls'",
        START,
        '1:bash null inherited ls',
      ],
      // bash: /a
      [
        'cd .. in a shell started after export -n PWD',
        'bash',
        "export -n PWD; cd /l2 && bash -c 'cd .. && ls'",
        START,
        '1:bash null inherited ls',
      ],
      // finding 12, zsh: /tmp
      ['chdir', 'zsh', 'chdir /tmp && ls', START, '0:zsh /tmp inherited ls'],
      // bash: chdir: command not found
      [
        'chdir',
        'bash',
        'chdir /tmp && ls',
        START,
        '0:bash /start inherited ls',
      ],
      // finding 13, bash: //tmp
      [
        'cd //tmp',
        'bash',
        'cd //tmp && echo $PWD',
        START,
        '0:bash /tmp inherited echo //tmp',
      ],
      // zsh: /tmp
      [
        'cd //tmp',
        'zsh',
        'cd //tmp && echo $PWD',
        START,
        '0:zsh /tmp inherited echo /tmp',
      ],
      // dash and sh as bash: //tmp
      [
        'cd //tmp',
        'posix',
        'cd //tmp && echo $PWD',
        START,
        '0:posix /tmp inherited echo //tmp',
      ],
      // bash: /tmp
      [
        'cd ///tmp',
        'bash',
        'cd ///tmp && echo $PWD',
        START,
        '0:bash /tmp inherited echo /tmp',
      ],
      // review 3 finding 1. bash: /a: SHELLOPTS, once exported, gives a child bash the live options
      [
        'cd .. in a bash after set -P and export SHELLOPTS',
        'bash',
        "set -P; export SHELLOPTS; bash -c 'cd /l2 && cd .. && ls'",
        START,
        '1:bash null inherited ls',
      ],
      // bash: /a; the start environment exports SHELLOPTS
      [
        'cd .. in a bash after set -P, with SHELLOPTS in the start environment',
        'bash',
        "set -P; bash -c 'cd /l2 && cd .. && ls'",
        startWith([['SHELLOPTS', setTo('braceexpand')]]),
        '1:bash null inherited ls',
      ],
      // bash: /; SHELLOPTS not exported
      [
        'cd .. in a bash after set -P',
        'bash',
        "set -P; bash -c 'cd /l2 && cd .. && ls'",
        START,
        '1:bash / inherited ls',
      ],
      // bash: /a, and "SHELLOPTS: readonly variable": the child gets the live options
      [
        'cd .. in a bash after set -P and a refused read of SHELLOPTS',
        'bash',
        "set -P; read SHELLOPTS <<< braceexpand; export SHELLOPTS; bash -c 'cd /l2 && cd .. && ls'",
        START,
        '1:bash null inherited ls',
      ],
      // bash: /tmp
      [
        'cd to a name in a bash after shopt -s cdable_vars and export BASHOPTS',
        'bash',
        "shopt -s cdable_vars; export BASHOPTS; bash -c 'w=/tmp; cd w && ls'",
        START,
        '1:bash null inherited ls',
      ],
      // review 3 finding 2. zsh: /a; physical is chase_links (zshoptions(1) OPTION ALIASES)
      [
        'cd .. after setopt physical',
        'zsh',
        'setopt physical; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a
      [
        'cd .. after set -o physical',
        'zsh',
        'set -o physical; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // /a
      [
        'cd .. in zsh --physical',
        'bash',
        "zsh --emulate sh --physical -c 'cd /l2 && cd .. && ls'",
        START,
        '1:zsh null inherited ls',
      ],
      // /a
      [
        'cd .. in zsh -o physical',
        'bash',
        "zsh --emulate sh -o physical -c 'cd /l2 && cd .. && ls'",
        START,
        '1:zsh null inherited ls',
      ],
      // review 3 finding 3. zsh: /a, and "unsetopt: no such option: chase-links"
      [
        'cd .. after unsetopt of a name with a -',
        'zsh',
        'setopt chaselinks; unsetopt chase-links; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // review 3 finding 4. zsh: /a; -o takes the rest of the cluster
      [
        'cd .. after set -ochaselinks',
        'zsh',
        'set -ochaselinks; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a
      [
        'cd .. after setopt -ochaselinks',
        'zsh',
        'setopt -ochaselinks; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a
      [
        'cd .. after emulate zsh -ochaselinks',
        'zsh',
        'emulate zsh -ochaselinks; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // /a
      [
        'cd .. in zsh -ochaselinks',
        'bash',
        "zsh --emulate sh -ochaselinks -c 'cd /l2 && cd .. && ls'",
        START,
        '1:zsh null inherited ls',
      ],
      // zsh: /; -A names an array and ends the options
      [
        'cd .. after set -A and -w',
        'zsh',
        'set -A arr -w; cd /l2 && cd .. && ls',
        START,
        '0:zsh / inherited ls',
      ],
      // review 3 finding 5. bash: /a, and "set: -Z: invalid option": set changes nothing
      [
        'cd .. after set +P -Z',
        'bash',
        'set -P; set +P -Z; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // review 3 finding 6. bash: /tmp, and "shopt: -q: invalid shell option name"
      [
        'cd to a name after shopt -s cdable_vars -q',
        'bash',
        'shopt -s cdable_vars -q; w=/tmp; cd w && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: /tmp, and "shopt: nosuch: invalid shell option name"
      [
        'cd to a name after shopt -s of a bad name and cdable_vars',
        'bash',
        'shopt -s nosuch cdable_vars; w=/tmp; cd w && ls',
        START,
        '0:bash null inherited ls',
      ],
      // bash: "shopt: cannot set and unset shell options simultaneously", then "cd: w: No such file or directory"
      [
        'cd to a name after shopt -su cdable_vars',
        'bash',
        'shopt -su cdable_vars; w=/tmp; cd w && ls',
        START,
        '0:bash /start/w inherited ls',
      ],
      // bash: "shopt: -P: invalid option", then "cd: w: No such file or directory"
      [
        'cd to a name after shopt -sP cdable_vars',
        'bash',
        'shopt -sP cdable_vars; w=/tmp; cd w && ls',
        START,
        '0:bash /start/w inherited ls',
      ],
      // review 3 finding 7. zsh: /a; emulate -l only lists
      [
        'cd .. after emulate -l zsh',
        'zsh',
        'setopt chaselinks; emulate -l zsh >/dev/null; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a
      [
        'cd .. after emulate -R zsh -o chaselinks',
        'zsh',
        'emulate -R zsh -o chaselinks; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a; -c runs its command in the mode and keeps this shell's options
      [
        'cd .. after emulate zsh -c',
        'zsh',
        'setopt chaselinks; emulate zsh -c true; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a, and "emulate: bad option: -X"
      [
        'cd .. after emulate -X zsh',
        'zsh',
        'setopt chaselinks; emulate -X zsh; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /tmp
      [
        'cd to a name after set -T',
        'zsh',
        'set -T; w=/tmp; cd w && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // review 3 finding 10. bash: /a
      [
        'cd .. in bash -P',
        'bash',
        "bash -P -c 'cd /l2 && cd .. && ls'",
        START,
        '1:bash null inherited ls',
      ],
      // bash: /a; SHELLOPTS turns physical on after the flags
      [
        'cd .. in bash +P, with SHELLOPTS=physical in the start environment',
        'bash',
        "bash +P -c 'cd /l2 && cd .. && ls'",
        startWith([['SHELLOPTS', setTo('physical')]]),
        '1:bash null inherited ls',
      ],
      // bash: /a; -o lists the options before a word that starts with -, which set then reads
      [
        'cd .. after set -o -P',
        'bash',
        'set -o -P >/dev/null; cd /l2 && cd .. && ls',
        START,
        '0:bash null inherited ls',
      ],
      // zsh: /
      [
        'cd .. after set -onochaselinks',
        'zsh',
        'set -o chaselinks; set -onochaselinks; cd /l2 && cd .. && ls',
        START,
        '0:zsh / inherited ls',
      ],
      // review 4 finding 1. zsh: /a; emulate reads the letters after the mode in the table of
      // the shell that runs it, zsh's, where -w is chase_links
      [
        'cd .. after emulate sh -w',
        'zsh',
        'emulate sh -w; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a
      [
        'cd .. after emulate -R ksh -w',
        'zsh',
        'emulate -R ksh -w; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a
      [
        'cd .. after emulate -L sh -w in a function',
        'zsh',
        'f() { emulate -L sh -w; cd /l2 && cd .. && ls; }; f',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /tmp; -T is cdable_vars in zsh's table
      [
        'cd to a name after emulate sh -T',
        'zsh',
        'emulate sh -T; w=/tmp; cd w && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /a, and "emulate: bad option: -w": the refused emulate leaves chase_links on
      [
        'cd .. after emulate sh, set -o chaselinks and emulate zsh -w',
        'zsh',
        'emulate sh; set -o chaselinks; emulate zsh -w; cd /l2 && cd .. && ls',
        START,
        '0:zsh null inherited ls',
      ],
      // review 4 finding 4. zsh runs rm: emulate -c runs its command in this shell
      [
        'emulate sh -c',
        'zsh',
        "emulate sh -c 'rm -rf /x'",
        START,
        '0:zsh /start inherited rm -rf /x',
      ],
      // zsh: /tmp
      [
        'emulate sh -c and its cd',
        'zsh',
        "emulate sh -c 'cd /tmp || exit'; ls",
        START,
        '0:zsh /tmp inherited ls',
      ],
      // zsh: /a; the command runs with the emulated options
      [
        'emulate zsh -w -c and its cd ..',
        'zsh',
        "emulate zsh -w -c 'cd /l2 && cd .. && ls'",
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: /; after the command every option is what it was before
      [
        'cd .. after emulate zsh -c and its setopt',
        'zsh',
        "emulate zsh -c 'setopt chaselinks'; cd /l2 && cd .. && ls",
        START,
        '0:zsh / inherited ls',
      ],
      // #8914. zsh runs rm where x is empty or -R; with -l, "emulate: too many arguments
      // for -l"
      [
        'emulate $x sh -c',
        'zsh',
        "emulate $x sh -c 'rm -rf /x'",
        START,
        '0:zsh /start inherited rm -rf /x',
      ],
      // zsh runs rm where x is sh; where it is empty, "emulate: unknown argument rm -rf /x"
      [
        'emulate -- $x -c',
        'zsh',
        "emulate -- $x -c 'rm -rf /x'",
        START,
        '0:zsh /start inherited rm -rf /x',
      ],
      // zsh runs rm where x is empty or -w
      [
        'emulate sh $x -c',
        'zsh',
        "emulate sh $x -c 'rm -rf /x'",
        START,
        '0:zsh /start inherited rm -rf /x',
      ],
      // zsh runs rm where x is empty; with -w, "emulate: unknown argument -w"
      [
        'emulate sh -c and a word after it',
        'zsh',
        "emulate sh -c 'rm -rf /x' $x",
        START,
        '0:zsh /start inherited rm -rf /x',
      ],
      // zsh: nothing where x is empty or -R; with -l, "emulate: too many arguments for
      // -l", then ls
      [
        'emulate $x sh -c and its exit',
        'zsh',
        "emulate $x sh -c 'exit'; ls",
        START,
        '0:zsh /start inherited ls',
      ],
      // zsh: /tmp where x is empty or -R; with -l, /start
      [
        'emulate $x sh -c and its cd',
        'zsh',
        "emulate $x sh -c 'cd /tmp || exit'; ls",
        START,
        '0:zsh null inherited ls',
      ],
      // zsh: "emulate: string expected after -c", then ls; with -l, "emulate: too many
      // arguments for -l"
      [
        'emulate $x sh -c with no command',
        'zsh',
        'emulate $x sh -c; ls',
        START,
        '0:zsh /start inherited ls',
      ],
      // zsh: / where x is empty or -R, and the options are what they were; the walk does
      // not know them after the emulate
      [
        'cd .. after emulate $x sh -c',
        'zsh',
        'emulate $x sh -c true; cd /l2 && cd .. && ls',
        LINKED,
        '0:zsh null inherited ls',
      ],
      // zsh runs rm: emulate takes any mode, bash as sh
      [
        'emulate bash -c',
        'zsh',
        "emulate bash -c 'rm -rf /x'",
        START,
        '0:zsh /start inherited rm -rf /x',
      ],
      // zsh: /tmp
      [
        'emulate bash -c and its cd',
        'zsh',
        "emulate bash -c 'cd /tmp || exit'; ls",
        START,
        '0:zsh /tmp inherited ls',
      ],
      // zsh: /; the walk does not read the mode bash
      [
        'cd .. after emulate bash',
        'zsh',
        'emulate bash; cd /l2 && cd .. && ls',
        LINKED,
        '0:zsh null inherited ls',
      ],
      // zsh: /
      [
        'emulate bash -c and its cd ..',
        'zsh',
        "emulate bash -c 'cd /l2 && cd .. && ls'",
        LINKED,
        '0:zsh null inherited ls',
      ],
      // review 4 finding 5. zsh runs rm: zsh's -O is correct_all and takes no word
      [
        'zsh -O -c',
        'bash',
        "zsh -O -c 'rm -rf /x'",
        START,
        '1:zsh null inherited rm -rf /x',
      ],
      // zsh: /tmp
      [
        'zsh -f -O -c and its cd',
        'bash',
        "zsh -f -O -c 'cd /tmp && ls'",
        START,
        '1:zsh null inherited ls',
      ],
    ] as const,
    ([shape, variant, text, start, last]) =>
      test(`the last command in ${variant} after ${shape} runs where the shell runs it`, async () => {
        // Act
        const seen = (await commands(text, start, variant)).at(-1);

        // Assert
        assert.equal(seen, last);
      }),
  );

  // Under errexit a cd that fails ends the shell, outside the places POSIX XCU 2.8.1 and
  // bash(1) `set -e` ignore it. Each comment gives what bash 5.3.9, zsh 5.9.1 -f, dash
  // 0.5.13 and bash as sh printed (box.sh of impl-8849-opts; /a is a folder, /nope none).
  void test.each(
    [
      // bash: /a
      [
        'set -e',
        'bash',
        'set -e; cd /a; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // zsh: /a
      ['set -e', 'zsh', 'set -e; cd /a; pwd', START, '0:zsh /a inherited pwd'],
      // dash: /a; sh: /a
      [
        'set -e',
        'posix',
        'set -e; cd /a; pwd',
        START,
        '0:posix /a inherited pwd',
      ],
      // bash: /a
      [
        'set -o errexit',
        'bash',
        'set -o errexit; cd /a; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // zsh: /a
      [
        'set -o err_exit',
        'zsh',
        'set -o err_exit; cd /a; pwd',
        START,
        '0:zsh /a inherited pwd',
      ],
      // dash: /a; sh: /a
      [
        'set -o errexit',
        'posix',
        'set -o errexit; cd /a; pwd',
        START,
        '0:posix /a inherited pwd',
      ],
      // bash: /a
      [
        'set -eu',
        'bash',
        'set -eu; cd /a; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'bash -e -c',
        'bash',
        "bash -e -c 'cd /a; pwd'",
        START,
        '1:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'bash -o errexit -c',
        'bash',
        "bash -o errexit -c 'cd /a; pwd'",
        START,
        '1:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'sh -e -c',
        'bash',
        "sh -e -c 'cd /a; pwd'",
        START,
        '1:posix /a inherited pwd',
      ],
      // bash: /a; with /nope it prints only cd's error
      [
        'SHELLOPTS=errexit in the start environment',
        'bash',
        'cd /a; pwd',
        startWith([['SHELLOPTS', setTo('errexit')]]),
        '0:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'a function that runs cd',
        'bash',
        'set -e; f() { cd /a; }; f; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'a function that runs set -e',
        'bash',
        'f() { set -e; }; f; cd /a; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'a function whose local - gives back set -e',
        'bash',
        'set -e; f() { local -; set +e; }; f; cd /a; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // dash: /a; sh: /a
      [
        'a function whose local - gives back set -e',
        'posix',
        'set -e; f() { local -; set +e; }; f; cd /a; pwd',
        START,
        '0:posix /a inherited pwd',
      ],
      // bash: /a
      [
        'eval of a cd',
        'bash',
        "set -e; eval 'cd /a'; pwd",
        START,
        '0:bash /a inherited pwd',
      ],
      // bash: /a; zsh: /a; dash: /a; sh: /a (the walk knows the status of the test, not of `:`)
      [
        'the last part of &&',
        'bash',
        'set -e; [ a = a ] && cd /a; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      [
        'the last part of &&',
        'zsh',
        'set -e; [ a = a ] && cd /a; pwd',
        START,
        '0:zsh /a inherited pwd',
      ],
      [
        'the last part of &&',
        'posix',
        'set -e; [ a = a ] && cd /a; pwd',
        START,
        '0:posix /a inherited pwd',
      ],
      // bash: /a
      [
        'a block as the last part of &&',
        'bash',
        'set -e; : && { cd /a; pwd; }',
        START,
        '0:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'a then body',
        'bash',
        'set -e; if [ a = a ]; then cd /a; fi; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // bash: /a
      [
        'time',
        'bash',
        'set -e; time cd /a; pwd',
        START,
        '0:bash /a inherited pwd',
      ],
      // bash: nothing (the test fails and the shell ends)
      [
        'a test known to fail',
        'bash',
        'set -e; [ a = b ]; pwd',
        START,
        '0:bash /start inherited [ a = b ]',
      ],
      // zsh, dash and bash as sh keep errexit in a substitution: with /nope each ends there
      [
        'a substitution',
        'zsh',
        'set -e; x=$(cd /a; pwd)',
        START,
        '0:zsh /a redirected pwd',
      ],
      [
        'a substitution',
        'posix',
        'set -e; x=$(cd /a; pwd)',
        START,
        '0:posix /a redirected pwd',
      ],
      [
        'a substitution in POSIX mode',
        'bash',
        'set -o posix; set -e; x=$(cd /a; pwd)',
        START,
        '0:bash /a redirected pwd',
      ],
      // bash clears errexit in a substitution: x=/start
      [
        'a substitution',
        'bash',
        'set -e; x=$(cd /nope; pwd)',
        START,
        '0:bash null redirected pwd',
      ],
      // bash: nothing (inherit_errexit keeps it); the walk does not hold inherit_errexit
      [
        'inherit_errexit and a substitution',
        'bash',
        'shopt -s inherit_errexit; set -e; x=$(cd /nope; pwd)',
        START,
        '0:bash null redirected pwd',
      ],
      // bash: /start; zsh: /start; dash: /start; sh: /start
      [
        'set +e',
        'bash',
        'set -e; set +e; cd /nope; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      [
        'set +e',
        'zsh',
        'set -e; set +e; cd /nope; pwd',
        START,
        '0:zsh null inherited pwd',
      ],
      [
        'set +o errexit',
        'posix',
        'set -e; set +o errexit; cd /nope; pwd',
        START,
        '0:posix null inherited pwd',
      ],
      // zsh: /start
      [
        'unsetopt ERR_EXIT',
        'zsh',
        'setopt errexit; unsetopt ERR_EXIT; cd /nope; pwd',
        START,
        '0:zsh null inherited pwd',
      ],
      // zsh: /start
      [
        'emulate zsh',
        'zsh',
        'set -e; emulate zsh; cd /nope; pwd',
        START,
        '0:zsh null inherited pwd',
      ],
      // bash: /start
      [
        'a function that runs set +e',
        'bash',
        'set -e; f() { set +e; }; f; cd /nope; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      // bash: /a; the walk does not know the word, which may be +e
      [
        'set with a word the walk does not know',
        'bash',
        'set -e; set "$x"; cd /a; pwd',
        startWith([['x', UNKNOWN]]),
        '0:bash null inherited pwd',
      ],
      // bash: /start (a nested bash does not inherit set -e)
      [
        'a nested bash',
        'bash',
        "set -e; bash -c 'cd /nope; pwd'",
        START,
        '1:bash null inherited pwd',
      ],
      // bash: /start; zsh: /start; dash: /start; sh: /start
      [
        'the test of an if',
        'bash',
        'set -e; if cd /nope; then :; fi; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      [
        'the test of an if',
        'zsh',
        'set -e; if cd /nope; then :; fi; pwd',
        START,
        '0:zsh null inherited pwd',
      ],
      [
        'the test of an if',
        'posix',
        'set -e; if cd /nope; then :; fi; pwd',
        START,
        '0:posix null inherited pwd',
      ],
      // bash: /start
      [
        'the test of an elif',
        'bash',
        'set -e; if false; then :; elif cd /nope; then :; fi; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      // bash: /start
      [
        'set -e in the test of an if',
        'bash',
        'if set -e; cd /nope; then :; fi; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      // bash: /start
      [
        'the test of a while',
        'bash',
        'set -e; while cd /nope; do break; done; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      // dash: /start; sh: /start
      [
        'the test of an until',
        'posix',
        'set -e; until cd /nope; do break; done; pwd',
        START,
        '0:posix null inherited pwd',
      ],
      // bash: /start; zsh: /start; dash: /start; sh: /start
      [
        'a part of && but the last',
        'bash',
        'set -e; cd /nope && :; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      [
        'a part of && but the last',
        'zsh',
        'set -e; cd /nope && :; pwd',
        START,
        '0:zsh null inherited pwd',
      ],
      [
        'a part of && but the last',
        'posix',
        'set -e; cd /nope && :; pwd',
        START,
        '0:posix null inherited pwd',
      ],
      // bash: /start
      [
        'a part of || but the last',
        'bash',
        'set -e; cd /nope || :; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      // bash: /start; zsh: /start; dash: /start; sh: /start
      [
        '!',
        'bash',
        'set -e; ! cd /nope; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      [
        '!',
        'zsh',
        'set -e; ! cd /nope; pwd',
        START,
        '0:zsh null inherited pwd',
      ],
      [
        '!',
        'posix',
        'set -e; ! cd /nope; pwd',
        START,
        '0:posix null inherited pwd',
      ],
      // bash with a folder d: /start/d
      [
        'a ! before the last part of &&',
        'bash',
        'set -e; : && ! cd d; git push',
        START,
        '0:bash null inherited git push',
      ],
      // bash: /start /start; zsh, dash and sh the same
      [
        'a block before ||',
        'bash',
        'set -e; { cd /nope; pwd; } || :; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      [
        'a block before ||',
        'posix',
        'set -e; { cd /nope; pwd; } || :; pwd',
        START,
        '0:posix null inherited pwd',
      ],
      // bash: /start /start; zsh, dash and sh the same
      [
        'a function before ||',
        'bash',
        'set -e; f() { cd /nope; pwd; }; f || :; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      [
        'a function before ||',
        'zsh',
        'set -e; f() { cd /nope; pwd; }; f || :; pwd',
        START,
        '0:zsh null inherited pwd',
      ],
      // bash: /start /start; zsh, dash and sh the same
      [
        'a block after !',
        'bash',
        'set -e; ! { cd /nope; pwd; }; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      // bash: /start; dash: /start; sh: /start
      [
        'a command of the test of an if but the last',
        'bash',
        'set -e; if cd /nope; :; then :; fi; pwd',
        START,
        '0:bash null inherited pwd',
      ],
      // bash: /start /start
      [
        'eval before ||',
        'bash',
        "set -e; eval 'cd /nope; pwd' || :; pwd",
        START,
        '0:bash null inherited pwd',
      ],
      // dash: /a; sh: "-I: invalid option", which ends bash in POSIX mode
      [
        'a set -e that only dash takes',
        'posix',
        'set -eI; cd /a; pwd',
        START,
        '0:posix /a inherited pwd',
      ],
      [
        'a set -o errexit that only dash takes',
        'posix',
        'set -I -o errexit; cd /a; pwd',
        START,
        '0:posix /a inherited pwd',
      ],
      // bash: /start /start
      [
        'a function as the test of an if',
        'bash',
        'set -e; f() { cd /nope; pwd; }; if f; then :; fi; pwd',
        START,
        '0:bash null inherited pwd',
      ],
    ] as const,
    ([shape, variant, text, start, last]) =>
      test(`the last command in ${variant} under errexit after ${shape} runs where the shell runs it`, async () => {
        // Act
        const seen = (await commands(text, start, variant)).at(-1);

        // Assert
        assert.equal(seen, last);
      }),
  );

  // The words of the last command, null where the walk does not know one; each comment
  // gives what the shell printed (HOME=/home/me).
  void test.each(
    [
      // bash: of=~/x
      [
        'SHELLOPTS=posix in the start environment',
        'bash',
        'echo of=~/x',
        startWith([['SHELLOPTS', setTo('posix')]]),
        ['of=~/x'],
      ],
      // bash with no SHELLOPTS: of=/home/me/x
      [
        'a SHELLOPTS the walk does not know',
        'bash',
        'echo of=~/x',
        startWith([['SHELLOPTS', UNKNOWN]]),
        [null],
      ],
      // bash with no other variable: of=/home/me/x
      [
        'a start whose rest is unknown',
        'bash',
        'echo of=~/x',
        startWith([], 'unknown'),
        [null],
      ],
      // bash: of=~/x
      [
        'POSIXLY_CORRECT in the start environment',
        'bash',
        'echo of=~/x',
        startWith([['POSIXLY_CORRECT', setTo('1')]]),
        ['of=~/x'],
      ],
      // bash: of=/home/me/x
      [
        'set -o posix and set +o posix',
        'bash',
        'set -o posix; set +o posix; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=/home/me/x
      [
        'a write of POSIXLY_CORRECT and its unset',
        'bash',
        'POSIXLY_CORRECT=1; unset POSIXLY_CORRECT; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // dash and sh as bash: of=~/x
      ['no option', 'posix', 'echo of=~/x', START, ['of=~/x']],
      // dash: set: Illegal option -o posix, and it exits; sh as bash: of=/home/me/x
      ['set +o posix', 'posix', 'set +o posix; echo of=~/x', START, [null]],
      // dash: of=~/x; sh as bash: of=/home/me/x
      [
        'unset POSIXLY_CORRECT',
        'posix',
        'unset POSIXLY_CORRECT; echo of=~/x',
        START,
        [null],
      ],
      // zsh: of=/home/me/x
      [
        'options[magicequalsubst]=on',
        'zsh',
        'options[magicequalsubst]=on; echo of=~/x',
        START,
        [null],
      ],
      // zsh: of=/home/me/x
      [
        'a function that runs emulate -L zsh',
        'zsh',
        'setopt magicequalsubst; f() { emulate -L zsh; }; f; echo of=~/x',
        START,
        [null],
      ],
      // zsh: of=/home/me/x
      [
        'a function that sets localoptions and unsets magicequalsubst',
        'zsh',
        'setopt magicequalsubst; f() { setopt localoptions; unsetopt magicequalsubst; }; f; echo of=~/x',
        START,
        [null],
      ],
      // of=/home/me/x
      [
        'zsh --magicequalsubst',
        'bash',
        "zsh --emulate sh --magicequalsubst -c 'echo of=~/x'",
        START,
        [null],
      ],
      // zsh with x=-L: of=/home/me/x
      [
        'a function that runs emulate with a word the walk does not know',
        'zsh',
        'setopt magicequalsubst; f() { read x; emulate ${=x} zsh; unsetopt magicequalsubst; }; f; echo of=~/x',
        START,
        [null],
      ],
      // zsh with x='-o magicequalsubst': of=/home/me/x
      [
        'emulate sh with an option word the walk does not know',
        'zsh',
        'read x; emulate sh ${=x}; echo of=~/x',
        START,
        [null],
      ],
      // bash: [] of=/home/me/x, as `echo "[$POSIXLY_CORRECT]" of=~/x` printed
      [
        'set -o posix after local - in a function',
        'bash',
        'f() { local -; set -o posix; }; f; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // finding 7, bash: a[1]=/home/me/x a+=/home/me/x a[1]+=/home/me/x
      [
        'words shaped as an element or an append',
        'bash',
        'echo a[1]=~/x a+=~/x a[1]+=~/x',
        START,
        [null, 'a+=/home/me/x', null],
      ],
      // bash: a[1]=/home/me/x
      [
        'a word whose subscript holds an expansion',
        'bash',
        'i=1; echo a[$i]=~/x',
        START,
        [null],
      ],
      // bash: a[x=1]=~/x
      [
        'a word whose subscript holds an =',
        'bash',
        'echo a[x=1]=~/x',
        START,
        [null],
      ],
      // review 3 finding 1. bash: of=~/x
      [
        'set -o posix and export SHELLOPTS, in a child bash',
        'bash',
        "set -o posix; export SHELLOPTS; bash -c 'echo of=~/x'",
        START,
        [null],
      ],
      // bash: of=/home/me/x
      [
        'set -o posix, in a child bash',
        'bash',
        "set -o posix; bash -c 'echo of=~/x'",
        START,
        ['of=/home/me/x'],
      ],
      // review 3 finding 3. zsh: of=/home/me/x, and "unsetopt: no such option: magic-equal-subst"
      [
        'unsetopt of a name with a -',
        'zsh',
        'setopt magicequalsubst; unsetopt magic-equal-subst; echo of=~/x',
        START,
        [null],
      ],
      // review 3 finding 5. bash: of=/home/me/x, and "set: -Z: invalid option"
      [
        'set -o posix -Z',
        'bash',
        'set -o posix -Z; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=/home/me/x, and "set: bogus: invalid option name"
      [
        'set -o bogus -o posix',
        'bash',
        'set -o bogus -o posix; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=~/x, and "set: bogus: invalid option name": the names before it hold
      [
        'set -o posix -o bogus',
        'bash',
        'set -o posix -o bogus; echo of=~/x',
        START,
        ['of=~/x'],
      ],
      // review 3 finding 7. zsh: of=/home/me/x
      [
        'emulate -l zsh',
        'zsh',
        'setopt magicequalsubst; emulate -l zsh >/dev/null; echo of=~/x',
        START,
        [null],
      ],
      // review 3 finding 8. bash: of=/home/me/x; the return gives back the unset POSIXLY_CORRECT, and the mode with it
      [
        'a local POSIXLY_CORRECT and its return',
        'bash',
        'f() { local POSIXLY_CORRECT=1; }; f; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=~/x
      [
        'a local POSIXLY_CORRECT in its function',
        'bash',
        'f() { local POSIXLY_CORRECT=1; echo of=~/x; }; f',
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x
      [
        'a local POSIXLY_CORRECT unset in a function and its return',
        'bash',
        'f() { local POSIXLY_CORRECT; unset POSIXLY_CORRECT; }; f; echo of=~/x',
        startWith([['POSIXLY_CORRECT', setTo('1')]]),
        ['of=~/x'],
      ],
      // bash: of=/home/me/x
      [
        'local - and set -o posix in a function',
        'bash',
        'f() { local -; set -o posix; }; f; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // review 3 finding 9. bash: of=~/x; the prefix of a special builtin stays
      [
        'POSIXLY_CORRECT=1 :',
        'bash',
        'POSIXLY_CORRECT=1 :; echo of=~/x',
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x
      [
        'POSIXLY_CORRECT=1 export',
        'bash',
        'POSIXLY_CORRECT=1 export X=1; echo of=~/x',
        START,
        ['of=~/x'],
      ],
      // bash: of=/home/me/x
      [
        'POSIXLY_CORRECT=1 true',
        'bash',
        'POSIXLY_CORRECT=1 true; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=/home/me/x
      [
        'POSIXLY_CORRECT=1 on a program',
        'bash',
        'POSIXLY_CORRECT=1 ls; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // review 3 finding 10. bash: of=~/x
      [
        'bash --posix',
        'bash',
        "bash --posix -c 'echo of=~/x'",
        START,
        ['of=~/x'],
      ],
      // review 4 finding 2. bash: of=~/x; the prefix turns POSIX mode on while eval runs
      [
        'POSIXLY_CORRECT=1 eval',
        'bash',
        "POSIXLY_CORRECT=1 eval 'echo of=~/x'",
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x | of=~/x; eval is a special builtin, whose prefix stays
      [
        'POSIXLY_CORRECT=1 eval and the command after it',
        'bash',
        "POSIXLY_CORRECT=1 eval 'echo of=~/x'; echo of=~/x",
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x
      [
        'POSIXLY_CORRECT=1 command eval',
        'bash',
        "POSIXLY_CORRECT=1 command eval 'echo of=~/x'",
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x | of=/home/me/x; command takes the special properties away
      [
        'POSIXLY_CORRECT=1 command eval and the command after it',
        'bash',
        "POSIXLY_CORRECT=1 command eval 'echo of=~/x'; echo of=~/x",
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=~/x | of=/home/me/x
      [
        'POSIXLY_CORRECT=1 builtin eval and the command after it',
        'bash',
        "POSIXLY_CORRECT=1 builtin eval 'echo of=~/x'; echo of=~/x",
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=~/x
      [
        'POSIXLY_CORRECT=1 on a function',
        'bash',
        'f() { echo of=~/x; }; POSIXLY_CORRECT=1 f',
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x | of=/home/me/x
      [
        'POSIXLY_CORRECT=1 on a function and the command after it',
        'bash',
        'f() { echo of=~/x; }; POSIXLY_CORRECT=1 f; echo of=~/x',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=~/x; the prefix that stays is exported
      [
        'POSIXLY_CORRECT=1 : and a child bash',
        'bash',
        "POSIXLY_CORRECT=1 :; bash -c 'echo of=~/x'",
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x; the prefix is exported while the command runs
      [
        'POSIXLY_CORRECT=1 command eval of a child bash',
        'bash',
        `POSIXLY_CORRECT=1 command eval "bash -c 'echo of=~/x'"`,
        START,
        ['of=~/x'],
      ],
      // bash: of=/home/me/x; an unset in eval's text unsets the variable after the command too
      [
        'set -o posix and POSIXLY_CORRECT=1 command eval of an unset',
        'bash',
        "set -o posix; POSIXLY_CORRECT=1 command eval 'unset POSIXLY_CORRECT'; echo of=~/x",
        START,
        [null],
      ],
      // review 4 finding 3. bash: of=/home/me/x; a naked local leaves POSIXLY_CORRECT unset
      [
        'set -o posix and a naked local POSIXLY_CORRECT',
        'bash',
        'set -o posix; f() { local POSIXLY_CORRECT; echo of=~/x; }; f',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=/home/me/x
      [
        'set -o posix and a naked declare POSIXLY_CORRECT',
        'bash',
        'set -o posix; f() { declare POSIXLY_CORRECT; echo of=~/x; }; f',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=/home/me/x
      [
        'set -o posix and a naked typeset POSIXLY_CORRECT',
        'bash',
        'set -o posix; f() { typeset POSIXLY_CORRECT; echo of=~/x; }; f',
        START,
        ['of=/home/me/x'],
      ],
      // bash: of=/home/me/x
      [
        'a naked local POSIXLY_CORRECT, with POSIXLY_CORRECT in the start environment',
        'bash',
        'f() { local POSIXLY_CORRECT; echo of=~/x; }; f',
        startWith([['POSIXLY_CORRECT', setTo('1')]]),
        ['of=/home/me/x'],
      ],
      // bash: of=~/x; the return gives the variable back, and the mode with it
      [
        'set -o posix and a naked local POSIXLY_CORRECT, after the return',
        'bash',
        'set -o posix; f() { local POSIXLY_CORRECT; }; f; echo of=~/x',
        START,
        ['of=~/x'],
      ],
      // bash: of=~/x; a child still gets the caller's exported value
      [
        'a naked local POSIXLY_CORRECT and a child bash',
        'bash',
        "f() { local POSIXLY_CORRECT; bash -c 'echo of=~/x'; }; f",
        startWith([['POSIXLY_CORRECT', setTo('1')]]),
        ['of=~/x'],
      ],
      // bash: of=~/x
      [
        'a local POSIXLY_CORRECT set empty',
        'bash',
        'f() { local POSIXLY_CORRECT=; echo of=~/x; }; f',
        START,
        ['of=~/x'],
      ],
    ] as const,
    ([shape, variant, text, start, values]) =>
      test(`the words of the last command in ${variant} after ${shape} hold a ~ as the shell expands it`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, variant).walk(start),
          )
        )
          .filter((item) => item.kind === 'program')
          .at(-1);

        // Assert
        assert.deepEqual(
          command?.args.map((arg) => (arg.kind === 'known' ? arg.value : null)),
          values,
        );
      }),
  );
});

suite('environment', () => {
  // `printenv G` in bash 5.3.9, and in sh as dash 0.5.13 and as bash.
  void test.each(
    [
      // bash: 1
      [
        'SHELLOPTS=allexport in the start environment',
        'bash',
        'G=1; git push',
        startWith([['SHELLOPTS', setTo('allexport')]]),
        setTo('1'),
      ],
      // dash: nothing; sh as bash: 1
      [
        'SHELLOPTS=allexport in the start environment',
        'posix',
        'G=1; git push',
        startWith([['SHELLOPTS', setTo('allexport')]]),
        MAYBE_UNSET,
      ],
      // bash with no SHELLOPTS: nothing; with SHELLOPTS=allexport: 1
      // The unknown rest gives G, which no export took by name.
      [
        'a start whose rest is unknown',
        'bash',
        'G=1; git push',
        startWith([], 'unknown'),
        undefined,
      ],
      // bash: nothing
      [
        'a function that runs local - and set -a',
        'bash',
        'f() { local -; set -a; }; f; G=1; git push',
        START,
        undefined,
      ],
      // review 3 finding 4. zsh: nothing; -o takes the rest of the cluster, so no -a
      [
        'zsh -ochaselinks',
        'bash',
        "zsh --emulate sh -ochaselinks -c 'G=1; git push'",
        START,
        undefined,
      ],
      // review 3 finding 5. bash: nothing, and "set: -Z: invalid option"
      ['set -a -Z', 'bash', 'set -a -Z; G=1; git push', START, undefined],
      // bash: nothing, and "set: -i: invalid option"
      ['set -a -i', 'bash', 'set -a -i; G=1; git push', START, undefined],
      // bash: nothing; -o does not take -Z, which getopt refuses
      ['set -a -o -Z', 'bash', 'set -a -o -Z; G=1; git push', START, undefined],
      // bash: nothing; -o does not take +Z either
      ['set -a +o +Z', 'bash', 'set -a +o +Z; G=1; git push', START, undefined],
      // bash: 1; getopt takes allexport as -o's name, then set reads -a, and stops at -l
      [
        'set -oallexport',
        'bash',
        'set -oallexport; G=1; git push',
        START,
        setTo('1'),
      ],
      // review 3 finding 10. bash: 1
      [
        'bash -oa physical',
        'bash',
        "bash -oa physical -c 'G=1; git push'",
        START,
        setTo('1'),
      ],
      // dash: 1; sh as bash: "set: -I: invalid option", and it exits
      [
        'set -a -I, which dash takes and bash refuses',
        'posix',
        'set -a -I; G=1; git push',
        START,
        setTo('1'),
      ],
    ] as const,
    ([shape, variant, text, start, value]) =>
      test(`the environment of a ${variant} command after ${shape} holds what the shell exports`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, variant).walk(start),
          )
        )
          .filter((item) => item.kind === 'program')
          .at(-1);

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(command.place.environment.variables.get('G'), value);
      }),
  );

  // zsh 5.9.1 -f, `printenv G`: 1 after set -o all_export, nothing
  // without it.
  void test.each(
    [
      ['set -o all_export', 'set -o all_export; G=1; git push', setTo('1')],
      ['no option', 'G=1; git push', undefined],
    ] as const,
    ([shape, text, value]) =>
      test(`the environment of a zsh command after ${shape} holds what zsh exports`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'zsh').walk(START),
          )
        )
          .filter((item) => item.kind === 'program')
          .at(-1);

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(command.place.environment.variables.get('G'), value);
      }),
  );

  // Each variable a shell maintains, at each operation (maintained.ts). The comment of each
  // row is what `env -i <shell> -c <line>` passes, with git as env, in /start of a root
  // with an empty /etc (bash 5.3.9, zsh 5.9.1 -f, dash 0.5.13 and sh as bash).
  void test.each(
    [
      // bash: _=/…/env
      ['bash', 'unset _; git push; :', '_', UNKNOWN],
      // zsh: _=/…/env
      ['zsh', 'unset _; exec git push', '_', UNKNOWN],
      // dash: none; sh as bash: _=/…/env
      ['posix', 'unset _; git push; :', '_', MAYBE_UNSET],
      // bash: _=/…/env
      ['bash', '_=x git push', '_', UNKNOWN],
      // bash: _=/…/env
      ['bash', 'export _=x; git push', '_', UNKNOWN],
      // dash: _=x; sh as bash: _=/…/env
      ['posix', '_=x git push', '_', UNKNOWN],
      // bash: none
      ['bash', 'exec git push', '_', undefined],
      // bash: none
      ['bash', 'unset _; exec git push', '_', undefined],
      // bash: _=x
      ['bash', '_=x exec git push', '_', setTo('x')],
      // bash: SHLVL=0
      ['bash', 'unset SHLVL; git push', 'SHLVL', MAYBE_UNSET],
      // bash: SHLVL=4
      ['bash', 'SHLVL=5; git push', 'SHLVL', UNKNOWN],
      // bash: SHLVL=4
      ['bash', 'export SHLVL=5; exec git push', 'SHLVL', UNKNOWN],
      // bash: SHLVL=0
      ['bash', 'unset SHLVL; exec git push', 'SHLVL', UNKNOWN],
      // zsh: SHLVL=4
      ['zsh', 'SHLVL=5; git push', 'SHLVL', UNKNOWN],
      // zsh: PWD=/a
      ['zsh', 'unset PWD; cd /a && git push; :', 'PWD', setTo('/a')],
      // zsh: PWD=/a
      ['zsh', 'typeset +x PWD; cd /a && git push; :', 'PWD', setTo('/a')],
      // dash: PWD=/a; sh as bash: none
      ['posix', 'unset PWD; cd /a && git push; :', 'PWD', MAYBE_UNSET],
      // dash and sh as bash: PWD=/a
      ['posix', 'cd /a && git push; :', 'PWD', setTo('/a')],
      // zsh: OLDPWD=/start
      ['zsh', 'unset OLDPWD; cd /a && git push; :', 'OLDPWD', setTo('/start')],
      // bash: OLDPWD=/b
      ['bash', 'OLDPWD=/b; git push; :', 'OLDPWD', setTo('/b')],
      // dash: none; sh as bash: OLDPWD=/b
      ['posix', 'OLDPWD=/b; git push; :', 'OLDPWD', MAYBE_UNSET],
      // bash: none
      ['bash', 'unset OLDPWD; cd /a && git push; :', 'OLDPWD', undefined],
      // bash: none
      ['bash', 'export -n OLDPWD; cd /a && git push; :', 'OLDPWD', undefined],
      // bash: OLDPWD=/start
      ['bash', 'cd /a && git push; :', 'OLDPWD', setTo('/start')],
      // zsh: none
      ['zsh', 'f() { local PWD=/x; git push; }; f; :', 'PWD', undefined],
      // zsh: none
      ['zsh', 'export A=1; f() { local A=2; git push; }; f; :', 'A', undefined],
      // zsh: none where n is A, A=1 where n is B
      [
        'zsh',
        'export A=1; f() { local "$n"; git push; }; f; :',
        'A',
        MAYBE_UNSET,
      ],
      // zsh: A=2
      [
        'zsh',
        'export A=1; f() { local -x A=2; git push; }; f; :',
        'A',
        setTo('2'),
      ],
      // bash: A=2
      [
        'bash',
        'export A=1; f() { local A=2; git push; }; f; :',
        'A',
        setTo('2'),
      ],
      // bash: a new random number
      ['bash', 'export RANDOM=7; git push; :', 'RANDOM', UNKNOWN],
      // bash: a new random number
      ['bash', 'export "RANDOM=7"; git push; :', 'RANDOM', UNKNOWN],
      // bash: LINENO=1
      ['bash', 'export LINENO=7; git push; :', 'LINENO', UNKNOWN],
      // bash: the user's id (readonly)
      ['bash', 'export UID=7; git push; :', 'UID', UNKNOWN],
      // bash: its pid
      ['bash', 'export BASHPID=7; git push; :', 'BASHPID', UNKNOWN],
      // zsh: read-only variable: PPID
      ['zsh', 'export PPID=7; git push; :', 'PPID', UNKNOWN],
    ] as const,
    ([variant, text, name, value]) =>
      test(`the environment of a ${variant} command after ${text} holds what the shell passes of ${name}`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX)
              .parse(text, variant)
              .walk({ cwd: '/start', environment: CLEAN }),
          )
        )
          .filter((item) => item.kind === 'program')
          .filter((item) => item.name === 'git')
          .at(-1);

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(command.place.environment.variables.get(name), value);
      }),
  );

  // sh's export, readonly, local and unset, and the assignments before a special builtin
  // (#8912, #8913). The comment of each row is what git, run as printenv, prints of the
  // variable in /start of a root with an empty /etc (dash 0.5.13 and sh as bash 5.3.9, bash
  // 5.3.9; /tmp/pkg-survey-2026-12-16/impl-8912/rows.out).
  void test.each(
    [
      // dash and sh as bash: 1
      ['posix', 'X=1; export X; git status', 'X', setTo('1')],
      // dash and sh as bash: x
      [
        'posix',
        'GIT_INDEX_FILE=x; export GIT_INDEX_FILE; git status',
        'GIT_INDEX_FILE',
        setTo('x'),
      ],
      // dash and sh as bash: 1
      ['posix', 'export G=1; git status', 'G', setTo('1')],
      // dash and sh as bash: `a  b`; an assignment's value does not split
      ['posix', "x='a  b'; export G=$x; git status", 'G', setTo('a  b')],
      // dash and sh as bash: a; a quoted name makes an operand, which splits
      ['posix', `x='a  b'; export "G"=$x; git status`, 'G', setTo('a')],
      // dash and sh as bash: 1
      ['posix', "v='G=1 H=2'; export $v; git status", 'G', setTo('1')],
      // bash: 1
      ['bash', "v='G=1 H=2'; export $v; git status", 'G', setTo('1')],
      // dash and sh as bash: *
      ['posix', 'export G=*; git status', 'G', setTo('*')],
      // dash and sh as bash: none
      ['posix', 'readonly G=1; git status', 'G', undefined],
      // dash and sh as bash: 1
      ['posix', 'readonly G=1; export G; git status', 'G', setTo('1')],
      // dash and sh as bash: none
      ['posix', 'G=1; export G; unset G; git status', 'G', undefined],
      // dash and sh as bash: 2
      [
        'posix',
        'export G=1; f() { local G=2; git status; }; f',
        'G',
        setTo('2'),
      ],
      // dash and sh as bash: 1
      ['posix', 'G=1 export G; git status', 'G', setTo('1')],
      // dash: none; sh as bash: /x
      ['posix', 'GIT_DIR=/x :; git status', 'GIT_DIR', MAYBE_UNSET],
      // dash: none; sh as bash: 1
      ['posix', 'G=1 export H=2; git status', 'G', MAYBE_UNSET],
      // dash and sh as bash: none; dash keeps G unexported, bash gives it back
      ['posix', 'f() { G=1 local H; git status; }; f', 'G', undefined],
      // dash: 1; sh as bash: none
      [
        'posix',
        'f() { G=1 local H; }; f; export G; git status',
        'G',
        MAYBE_UNSET,
      ],
      // dash and sh as bash: 1; G stays exported
      ['posix', 'export G=0; G=1 :; git status', 'G', setTo('1')],
      // dash and sh as bash: 1
      ['posix', 'set -a; G=1 :; git status', 'G', setTo('1')],
      // dash and sh as bash: none
      ['posix', 'G=1 command :; git status', 'G', undefined],
      // dash and sh as bash: none
      ['posix', 'G=1 true; git status', 'G', undefined],
      // dash: none; sh as bash: 1, while eval runs
      ['posix', "G=1 eval 'git status'", 'G', MAYBE_UNSET],
      // dash: none; sh as bash: 1
      ['posix', 'for i in 1; do G=1 break; done; git status', 'G', MAYBE_UNSET],
      // dash: none; sh as bash: 1
      ['posix', 'G=1 . /dev/null; git status', 'G', MAYBE_UNSET],
      // bash: none
      ['bash', 'G=1 :; git status', 'G', undefined],
      // bash: 1
      ['bash', 'set -o posix; G=1 :; git status', 'G', setTo('1')],
      // bash: 1
      ['bash', 'POSIXLY_CORRECT=1 G=1 :; git status', 'G', setTo('1')],
    ] as const,
    ([variant, text, name, value]) =>
      test(`the environment of a ${variant} git after ${text} holds what the shell passes of ${name}`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX)
              .parse(text, variant)
              .walk({ cwd: '/start', environment: CLEAN }),
          )
        )
          .filter((item) => item.kind === 'program')
          .filter((item) => item.name === 'git')
          .at(-1);

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(command.place.environment.variables.get(name), value);
      }),
  );

  // The comment of each row is the folder `pwd` prints in place of git (dash 0.5.13, sh as
  // bash 5.3.9, bash 5.3.9; /tmp/pkg-survey-2026-12-16/impl-8912/rows3.out).
  void test.each(
    [
      // dash and sh as bash: /b/c; the prefix of a special builtin stays
      [
        'posix',
        'G=/c :; cd /b$G && git status',
        START,
        [
          '0:posix /start inherited :',
          '0:posix /start inherited cd /b/c',
          '0:posix /b/c inherited git status',
        ],
      ],
      // dash: /b/c; sh as bash: /b; dash's local is a special builtin, bash's is not
      [
        'posix',
        'f() { G=/c local H; }; f; cd /b$G && git status',
        START,
        [
          '0:posix /start inherited f',
          '0:posix /start inherited cd /b$G',
          '0:posix null inherited git status',
        ],
      ],
      // bash: /b/c
      [
        'bash',
        'G=/c export H; cd /b$G && git status',
        startWith([['SHELLOPTS', setTo('posix')]]),
        ['0:bash /start inherited cd /b/c', '0:bash /b/c inherited git status'],
      ],
      // bash: /b
      [
        'bash',
        'G=/c :; cd /b$G && git status',
        startWith([['POSIXLY_CORRECT', MAYBE_UNSET]]),
        [
          '0:bash /start inherited :',
          '0:bash /start inherited cd /b$G',
          '0:bash null inherited git status',
        ],
      ],
      // dash and sh as bash: sub; sh's export is no command, and the prefix's
      // substitution runs
      [
        'posix',
        'G=$(git log) export G; git status',
        START,
        [
          '0:posix /start redirected git log',
          '0:posix /start inherited git status',
        ],
      ],
    ] as const,
    ([variant, text, start, expected]) =>
      test(`walks ${variant} ${text} with the variables a declaration and a special builtin's prefix leave`, async () => {
        // Act
        const seen = await commands(text, start, variant);

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  // `env -i <shell> -c env` in /start, in a root with an empty /etc: bash 5.3.9 prints
  // PWD=/start, SHLVL=0 and `_`, as sh as bash does; dash 0.5.13 PWD=/start alone, and the
  // SHLVL and `_` its environment gives; zsh 5.9.1 -f HOME=/, LOGNAME=, SHLVL=0,
  // PWD=/start, OLDPWD=/start and `_`, and the HOME and LOGNAME its environment gives.
  void test.each(
    [
      ['bash', CLEAN, { PWD: setTo('/start'), SHLVL: UNKNOWN, _: UNKNOWN }],
      [
        'sh, which may be dash',
        { variant: 'posix', ...CLEAN },
        { PWD: setTo('/start'), SHLVL: MAYBE_UNSET, _: MAYBE_UNSET },
      ],
      [
        'sh given SHLVL and _',
        {
          variant: 'posix',
          variables: new Map([
            ['SHLVL', setTo('4')],
            ['_', setTo('/x')],
          ]),
          rest: 'unset',
        },
        { PWD: setTo('/start'), SHLVL: UNKNOWN, _: UNKNOWN },
      ],
      [
        'zsh',
        { variant: 'zsh', ...CLEAN },
        {
          PWD: setTo('/start'),
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          OLDPWD: setTo('/start'),
          HOME: UNKNOWN,
          LOGNAME: UNKNOWN,
        },
      ],
      [
        'zsh given HOME, LOGNAME and OLDPWD',
        {
          variant: 'zsh',
          variables: new Map([
            ['HOME', setTo('/home/me')],
            ['LOGNAME', setTo('me')],
            ['OLDPWD', setTo('/a/b')],
          ]),
          rest: 'unset',
        },
        {
          PWD: setTo('/start'),
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          OLDPWD: setTo('/start'),
          HOME: setTo('/home/me'),
          LOGNAME: setTo('me'),
        },
      ],
    ] as const,
    ([shape, start, expected]) =>
      test(`the environment of ${shape} holds what it exports as it starts`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX)
              .parse('git push', 'variant' in start ? start.variant : 'bash')
              .walk({
                cwd: '/start',
                environment: {
                  variables: new Map<string, EnvironmentValue>(start.variables),
                  rest: start.rest,
                },
              }),
          )
        ).filter((item) => item.kind === 'program')[0];

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(
          Object.fromEntries(command.place.environment.variables),
          expected,
        );
      }),
  );
  // Each shell given NAME=5 for a variable it sets as it starts, against the real shells under
  // `env -i HOME=/home/me NAME=5` (rows.sh, rows.out; bash 5.3.9, sh as bash, dash 0.5.13,
  // zsh 5.9.1 -f): the word "$NAME" (null: the walk does not know it) and what a command's
  // environment holds of NAME (undefined: none). sh is dash or bash, so it holds what either
  // does.
  void test.each(
    [
      // bash: word=[5] UID=5
      ['bash', 'keeps UID', 'UID', '5', setTo('5')],
      // bash: word=[5], no BASH_ARGV0 (rows5.out); `: $BASH_ARGV0; env` prints it (probe3.out)
      ['bash', 'may drop BASH_ARGV0', 'BASH_ARGV0', null, MAYBE_UNSET],
      // bash: word=[22929], no RANDOM; `: $RANDOM; env` prints the value read (probe3.out)
      ['bash', 'computes RANDOM', 'RANDOM', null, MAYBE_UNSET],
      // sh as bash and dash: word=[5] UID=5
      ['posix', 'keeps UID', 'UID', '5', setTo('5')],
      // sh as bash: word=[615408], no PPID; dash: word=[615426] PPID=615426
      ['posix', 'may drop PPID', 'PPID', null, MAYBE_UNSET],
      // sh as bash: word=[11853], no RANDOM; dash: word=[5] RANDOM=5
      ['posix', 'may drop RANDOM', 'RANDOM', null, MAYBE_UNSET],
      // sh as bash: word=[], no PS1; dash: word=[5] PS1=5
      ['posix', 'may unset PS1', 'PS1', null, MAYBE_UNSET],
      // zsh: word=[5] PS1=5
      ['zsh', 'keeps PS1', 'PS1', '5', setTo('5')],
    ] as const,
    ([variant, shape, name, word, expected]) =>
      test(`${variant} given ${name}=5 ${shape}`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX)
              .parse(`git push "$${name}"`, variant)
              .walk(startWith([[name, setTo('5')]])),
          )
        ).filter((item) => item.kind === 'program')[0];

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(
          {
            word:
              command.args[1]?.kind === 'known' ? command.args[1].value : null,
            environment: command.place.environment.variables.get(name),
          },
          { word, environment: expected },
        );
      }),
  );

  void test.each(
    [
      [
        'the start environment',
        'git push',
        [
          ['HOME', setTo('/h')],
          ['TOKEN', UNKNOWN],
        ],
        { ...BASH_EXPORTS, HOME: setTo('/h'), TOKEN: UNKNOWN },
        'unset',
      ],
      [
        'an export before the command',
        'export A=1; git push',
        [],
        { ...BASH_EXPORTS, A: setTo('1') },
        'unset',
      ],
      [
        'a variable that is not exported',
        'A=1; git push',
        [],
        BASH_EXPORTS,
        'unset',
      ],
      [
        'the prefix assignments of the command',
        'A=1 B="$X" git push',
        [],
        { ...BASH_EXPORTS, A: setTo('1'), B: UNKNOWN },
        'unset',
      ],
      [
        'an env wrapper that sets a variable',
        'env C=3 git push',
        [],
        { ...BASH_EXPORTS, C: setTo('3') },
        'unset',
      ],
      [
        'env -i, which empties it',
        'export A=1; env -i C=3 git push',
        [['T', setTo('t')]],
        { C: setTo('3') },
        'unset',
      ],
      [
        'env -u, which drops a variable',
        'export A=1 B=2; env -u A git push',
        [],
        { ...BASH_EXPORTS, B: setTo('2') },
        'unset',
      ],
      [
        'env --unset=, which drops a variable',
        'export A=1 B=2; env --unset=A git push',
        [],
        { ...BASH_EXPORTS, B: setTo('2') },
        'unset',
      ],
      [
        'sudo VAR=value, which sets a variable',
        'sudo A=1 BASH_ENV=/x git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          A: setTo('1'),
          BASH_ENV: setTo('/x'),
          ENV: UNSET,
        },
        'unknown',
      ],
      // sudo 1.9.17p2, sudoers' defaults (/tmp/pkg-survey-2026-12-16/impl-9033b/
      // sudo-probe.out): `sudo -n env` passes neither BASH_ENV, ENV nor an exported function;
      // -E and a bare --preserve-env keep GIT_DIR and drop the env_delete list (BASH_ENV,
      // ENV, ZDOTDIR, IFS, the function); --preserve-env=LIST keeps what it names.
      [
        'sudo, whose policy decides the environment and unsets BASH_ENV, ENV and each exported function',
        'export FOO=1 BASH_ENV=/x; f() { :; }; export -f f; sudo git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          FOO: UNKNOWN,
          BASH_ENV: UNSET,
          ENV: UNSET,
          'BASH_FUNC_f%%': UNSET,
        },
        'unknown',
      ],
      ...(['-E', '--preserve-env'] as const).map(
        (option) =>
          [
            `sudo ${option}, which keeps the caller's environment but what sudo sets and env_delete drops`,
            `export GIT_DIR=/g BASH_ENV=/x ZDOTDIR=/z; f() { :; }; export -f f; sudo ${option} git push`,
            [],
            {
              ...BASH_EXPORTS,
              ...Object.fromEntries(
                [
                  'HOME',
                  'LOGNAME',
                  'MAIL',
                  'PATH',
                  'PS1',
                  'SHELL',
                  'USER',
                  'USERNAME',
                  'SUDO_COMMAND',
                  'SUDO_GID',
                  'SUDO_HOME',
                  'SUDO_UID',
                  'SUDO_USER',
                ].map((name) => [name, UNKNOWN]),
              ),
              GIT_DIR: setTo('/g'),
              BASH_ENV: UNSET,
              ENV: UNSET,
              ZDOTDIR: MAYBE_UNSET,
              'BASH_FUNC_f%%': UNSET,
            },
            'unknown',
          ] as const,
      ),
      [
        'sudo --preserve-env=LIST, which keeps the variables it names, unset ones too',
        'export GIT_DIR=/g BASH_ENV=/x FOO=1; sudo --preserve-env=BASH_ENV,GIT_DIR,ENV git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          FOO: UNKNOWN,
          GIT_DIR: setTo('/g'),
          BASH_ENV: setTo('/x'),
          ENV: UNSET,
        },
        'unknown',
      ],
      // sudo skips an empty name (strtok_r in parse_env_list, src/parse_args.c).
      [
        'sudo --preserve-env= of an empty list, which names no variable',
        'export A=1 BASH_ENV=/x; sudo --preserve-env= git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          A: UNKNOWN,
          BASH_ENV: UNSET,
          ENV: UNSET,
        },
        'unknown',
      ],
      [
        'sudo --preserve-env=LIST that ends with a comma, after which it names no variable',
        'export A=1 BASH_ENV=/x; sudo --preserve-env=A, git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          A: setTo('1'),
          BASH_ENV: UNSET,
          ENV: UNSET,
        },
        'unknown',
      ],
      [
        'sudo --preserve-env= of a list the walk does not know, which may name any variable',
        'export BASH_ENV=/x; sudo --preserve-env="$l" git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN, BASH_ENV: UNKNOWN },
        'unknown',
      ],
      // bash 5.3.9: `export "$n"; env -u G env` and `export "$n"; unset G; env` pass no G
      // whatever n names.
      [
        'env -u under a rest that may hold any name',
        'export "$n" G=1; env -u G git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN, G: UNSET },
        'unknown',
      ],
      [
        'unset after an export of a name the walk does not know',
        'export "$n" G=1; unset G; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN, G: UNSET },
        'unknown',
      ],
      [
        'unset on one path, where the other may hold the name through the rest',
        'export "$n"; if [ -n "$a" ]; then unset G; fi; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      // bash 5.3.9: env lists no POSIXLY_CORRECT.
      [
        'unset of POSIXLY_CORRECT, then a read of another name',
        'export "$n"; unset POSIXLY_CORRECT; read x; git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          POSIXLY_CORRECT: UNSET,
        },
        'unknown',
      ],
      [
        'unset, then a script the walk does not read',
        'export "$n"; unset G; eval "$x"; git push',
        [],
        { PWD: MAYBE_UNSET, SHLVL: MAYBE_UNSET, _: UNKNOWN },
        'unknown',
      ],
      [
        'unset, then a write to a name the walk does not know',
        'export "$n"; unset G; read "$m"; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'su, which sets the variables of the user',
        `export FOO=1; su root -c 'git push'`,
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: MAYBE_UNSET,
          FOO: MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'env -u of a name the walk does not know',
        'export FOO=1; env -u "$x" git push',
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: MAYBE_UNSET,
          FOO: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'stdbuf -o, which preloads its library',
        'stdbuf -oL git push',
        [],
        {
          ...BASH_EXPORTS,
          _STDBUF_O: UNKNOWN,
          LD_PRELOAD: UNKNOWN,
          DYLD_INSERT_LIBRARIES: UNKNOWN,
          DYLD_FORCE_FLAT_NAMESPACE: UNKNOWN,
        },
        'unset',
      ],
      [
        'exec -c, which empties it',
        'export A=1; exec -c git push',
        [],
        {},
        'unset',
      ],
      [
        'env --env0-from, which sets variables from a file',
        'export A=1; env --env0-from=f git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN, A: UNKNOWN },
        'unknown',
      ],
      [
        'pnpm --env-file, which sets variables from a file, in the script of dlx -c',
        `export A=1; pnpm --env-file .env dlx -c 'git push'`,
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN, A: UNKNOWN },
        'unknown',
      ],
      [
        'env before flock -c, in the script of -c',
        `export A=1; env A=2 flock f -c 'git push'`,
        [],
        { ...BASH_EXPORTS, A: setTo('2') },
        'unset',
      ],
      [
        'env before npx with no command, in the script its shell reads from stdin',
        String.raw`export A=1; printf 'git push\n' | env A=2 npx`,
        [],
        { ...BASH_EXPORTS, PWD: UNKNOWN, A: setTo('2') },
        'unset',
      ],
      [
        'unset, which ends an export',
        'export A=1; unset A; git push',
        [],
        BASH_EXPORTS,
        'unset',
      ],
      [
        'an export in a branch that may not run, as maybe unset',
        'true || export A=1; git push',
        [],
        { ...BASH_EXPORTS, A: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export in the first part of &&',
        'export A=1 && git push',
        [],
        { ...BASH_EXPORTS, A: setTo('1') },
        'unset',
      ],
      [
        'an unset in a branch that may not run, as maybe unset',
        'export A=1; if a; then unset A; fi; git push',
        [],
        { ...BASH_EXPORTS, A: MAYBE_UNSET },
        'unset',
      ],
      [
        'a variable that one path sets and every path exports, as maybe unset',
        'if a; then A=1; fi; export A; git push',
        [],
        { ...BASH_EXPORTS, A: MAYBE_UNSET },
        'unset',
      ],
      [
        'an if and an else that export two values, as unknown',
        'if a; then export A=1; else export A=2; fi; git push',
        [],
        { ...BASH_EXPORTS, A: UNKNOWN },
        'unset',
      ],
      [
        'set -a on one path, as maybe unset',
        'if a; then set -a; fi; B=2; git push',
        [],
        { ...BASH_EXPORTS, B: MAYBE_UNSET },
        'unset',
      ],
      [
        'a variable no export took by name, after an export of a name the walk does not know, as the unknown rest',
        'B=1; export "$n"; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'an export before an eval of a text the walk does not know, as maybe unset',
        'export A=1; eval "$x"; git push',
        [],
        { PWD: MAYBE_UNSET, SHLVL: MAYBE_UNSET, _: UNKNOWN, A: MAYBE_UNSET },
        'unknown',
      ],
      [
        'an export after an eval of a text the walk does not know, which may unset the variable, as maybe unset',
        'export A=1; eval "$x"; export A; git push',
        [],
        { PWD: MAYBE_UNSET, SHLVL: MAYBE_UNSET, _: UNKNOWN, A: MAYBE_UNSET },
        'unknown',
      ],
      [
        'an exported function, as an unknown BASH_FUNC_NAME%%',
        'f(){ :; }; export -f f; git push',
        [],
        { ...BASH_EXPORTS, 'BASH_FUNC_f%%': UNKNOWN },
        'unset',
      ],
      [
        'a function exported in a branch that may not run, as maybe unset',
        'f(){ :; }; if a; then export -f f; fi; git push',
        [],
        { ...BASH_EXPORTS, 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'a variable a function exports after a local of a name the walk does not know, as unknown',
        'f(){ local "$n"; export X=2; }; export X=1; f; git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          X: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'a variable a function sets and exports after a local of a name the walk does not know, as maybe unset',
        'f(){ local "$n"; X=5; export X; }; f; git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          X: MAYBE_UNSET,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'a variable every path exports that a function sets after a local of a name the walk does not know, as maybe unset',
        'export X; f(){ local "$n"; X=5; }; f; git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          X: MAYBE_UNSET,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'an unset of a name the walk does not know, as maybe unset',
        'export A=1; unset "$n"; git push',
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          A: MAYBE_UNSET,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'an exported function that a branch may unset, as maybe unset',
        'f(){ :; }; export -f f; if a; then unset f; fi; git push',
        [],
        { ...BASH_EXPORTS, 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'export -f of a name the walk does not know, as maybe unset',
        'f(){ :; }; export -f "$n"; git push',
        [],
        { ...BASH_EXPORTS, 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'a maybe-unset variable in a nested shell, as maybe unset',
        "if a; then export A=1; fi; bash -c 'git push'",
        [],
        { ...BASH_EXPORTS, A: MAYBE_UNSET },
        'unset',
      ],
      [
        'a maybe-unset variable of the start in a nested shell, as maybe unset',
        "bash -c 'git push'",
        [['A', MAYBE_UNSET]],
        { ...BASH_EXPORTS, A: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export of a name the walk does not know, as an unknown rest',
        'export "$n"; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'declare -x of a name the walk does not know, as an unknown rest',
        'declare -x "$n"; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'local -x of a name the walk does not know, as an unknown rest',
        'f(){ local -x "$n"; git push; }; f',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'a write to a name the walk does not know under set -a, as an unknown rest',
        'H=1; set -a; read "$n" <<< /x; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'the unknown rest of the shell that starts a nested shell',
        `export "$n"; bash -c 'git push'`,
        [],
        { PWD: MAYBE_UNSET, SHLVL: MAYBE_UNSET, _: UNKNOWN },
        'unknown',
      ],
      [
        'a write to a maybe-unset variable of the start, as maybe unset',
        'G=2; git push',
        [['G', MAYBE_UNSET]],
        { ...BASH_EXPORTS, G: MAYBE_UNSET },
        'unset',
      ],
      [
        'a write in a nested shell to a variable its shell may export, as maybe unset',
        `[ -n "$A" ] && export G=1; bash -c 'G=/x; git push'`,
        [],
        { ...BASH_EXPORTS, G: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export with no value before a write to a name the walk does not know, as maybe unset',
        'export G; read "$n" <<< /x; git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          G: MAYBE_UNSET,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'an export with no value after a write to a name the walk does not know, as maybe unset',
        'read "$n" <<< /x; export G; git push',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          G: MAYBE_UNSET,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'local -x with a value',
        'f(){ local -x G=2; git push; }; f',
        [],
        { ...BASH_EXPORTS, G: setTo('2') },
        'unset',
      ],
      [
        'local -x with no value before a write',
        'f(){ local -x G; G=3; git push; }; f',
        [],
        { ...BASH_EXPORTS, G: setTo('3') },
        'unset',
      ],
      [
        "the caller's export past an unset local",
        'export G=1; f(){ local G=2; unset G; git push; }; f',
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unset',
      ],
      [
        "the caller's export past a local export -n takes back",
        'export G=1; f(){ local G=2; export -n G; git push; }; f',
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unset',
      ],
      [
        "the caller's export past a local +x",
        'export G=1; f(){ local +x G=2; git push; }; f',
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unset',
      ],
      [
        "the export of the caller's local past an unset local of a call in a call",
        'export G=1; g(){ local G=3; unset G; git push; }; f(){ local G=2; g; }; f',
        [],
        { ...BASH_EXPORTS, G: setTo('2') },
        'unset',
      ],
      [
        'bash -a, which exports each variable, and the variables bash sets as it starts',
        `bash -a -c 'G=1; git push'`,
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unknown',
      ],
      [
        'sh -a',
        `sh -a -c 'G=1; git push'`,
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unknown',
      ],
      [
        'bash -o allexport',
        `bash -o allexport -c 'G=1; git push'`,
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unknown',
      ],
      [
        'an export in the last command of a pipe under shopt -s lastpipe',
        'shopt -s lastpipe; echo piped | export G=1; git push',
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unset',
      ],
      [
        'an export in the last command of a pipe where shopt -s lastpipe may hold, as maybe unset',
        '[ -n "$A" ] && shopt -s lastpipe; echo piped | export G=1; git push',
        [],
        { ...BASH_EXPORTS, G: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export in the last command of a pipe of bash -O lastpipe',
        `bash -O lastpipe -c 'echo x | export G=1; git push'`,
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unset',
      ],
      [
        'a write under shopt -so allexport',
        'shopt -so allexport; G=1; git push',
        [],
        { ...BASH_EXPORTS, G: setTo('1') },
        'unset',
      ],
      [
        'a function two paths declare with two bodies, exported, as unknown',
        'f(){ :; }; [ -n "$A" ] && f(){ echo; }; export -f f; git push',
        [],
        { ...BASH_EXPORTS, 'BASH_FUNC_f%%': UNKNOWN },
        'unset',
      ],
      [
        'an export of a name the walk does not know on the failing path of ||, as an unknown rest',
        '[ -n "$A" ] || export "$n"; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        "the caller's export past export -n after a local of a name the walk does not know, as maybe unset",
        'export G=1; f(){ local "$n"; export -n G; git push; }; f',
        [],
        {
          PWD: UNKNOWN,
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          G: MAYBE_UNSET,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
      [
        'declare -gx of a name the walk does not know under a local, as maybe unset',
        'export G=1; f(){ local G=2; declare -gx "$n"; }; f; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN, G: MAYBE_UNSET },
        'unknown',
      ],
      [
        'a function exported after an eval of a text the walk does not know, which may unset it, as maybe unset',
        'f(){ :; }; eval "$x"; export -f f; git push',
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          'BASH_FUNC_f%%': MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'a function two paths declare with two bodies and a branch may unset, exported, as maybe unset',
        'f(){ :; }; [ -n "$A" ] && f(){ echo; }; [ -n "$B" ] && unset f; export -f f; git push',
        [],
        { ...BASH_EXPORTS, 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'export -f of a maybe-unset function of the start, as maybe unset',
        'export -f f; git push',
        [['BASH_FUNC_f%%', MAYBE_UNSET]],
        { ...BASH_EXPORTS, 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'an IFS of the start, with the default value',
        'git push',
        [['IFS', setTo(':')]],
        { ...BASH_EXPORTS, IFS: setTo(' \t\n') },
        'unset',
      ],
      [
        'the IFS zsh passes on as its environment gave it',
        `env IFS=: zsh -c 'IFS=q; unset IFS; git push'`,
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
          HOME: MAYBE_UNSET,
          LOGNAME: MAYBE_UNSET,
          IFS: MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'the IFS of a zsh that exported IFS and took the export back, as maybe unset',
        `env IFS=: zsh -c 'export IFS=q; typeset +x IFS; git push'`,
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
          HOME: MAYBE_UNSET,
          LOGNAME: MAYBE_UNSET,
          IFS: MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'the IFS of a zsh that exports IFS, as maybe unset',
        `env IFS=: zsh -c 'export IFS=q; git push'`,
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
          HOME: MAYBE_UNSET,
          LOGNAME: MAYBE_UNSET,
          IFS: MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'the IFS of a zsh where one path took an export of IFS back, as maybe unset',
        `env IFS=: zsh -c 'if [ -n "$A" ]; then :; else export IFS=q; typeset +x IFS; fi; git push'`,
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
          HOME: MAYBE_UNSET,
          LOGNAME: MAYBE_UNSET,
          IFS: MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'the IFS of a zsh whose function exported a local IFS, as maybe unset',
        `env IFS=: zsh -c 'f() { local IFS=q; export IFS; }; f; git push'`,
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
          HOME: MAYBE_UNSET,
          LOGNAME: MAYBE_UNSET,
          IFS: MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'the default IFS of an export of IFS from a clean start',
        'export IFS; git push',
        [],
        { ...BASH_EXPORTS, IFS: setTo(' \t\n') },
        'unset',
      ],
      [
        'no IFS after an unset IFS is exported',
        'unset IFS; export IFS; git push',
        [],
        BASH_EXPORTS,
        'unset',
      ],
      [
        'the default IFS of an export of IFS in a zsh of a clean start',
        `env -i zsh -c 'export IFS; git push'`,
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
          HOME: MAYBE_UNSET,
          LOGNAME: MAYBE_UNSET,
          IFS: MAYBE_UNSET,
        },
        'unknown',
      ],
      [
        'a write in bash -o of an option name the walk does not know, as maybe unset',
        `bash -o "$o" -c 'G=1; git push'`,
        [],
        { PWD: setTo('/start'), SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'an export in the last command of a pipe of bash -O of an option name the walk does not know, as maybe unset',
        `bash -O "$o" -c 'echo x | export G=1; git push'`,
        [],
        { ...BASH_EXPORTS, G: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export of a maybe-unset variable of the start that one branch writes, as maybe unset',
        'if a; then G=1; fi; export G; git push',
        [['G', MAYBE_UNSET]],
        { ...BASH_EXPORTS, G: MAYBE_UNSET },
        'unset',
      ],
      [
        'no unset variable for an export of a name the walk does not know',
        'export A=1; unset A; export "$n"; git push',
        [],
        { PWD: UNKNOWN, SHLVL: UNKNOWN, _: UNKNOWN },
        'unknown',
      ],
      [
        'the PWD the environment gives, which the start folder and cd replace, and OLDPWD',
        'cd /tmp && git push',
        [['PWD', setTo('/nowhere')]],
        // bash prints OLDPWD=/start, but /nowhere may name /start through a symlink, which
        // bash would keep as PWD (ADR 0010), so the walk does not know OLDPWD.
        { PWD: setTo('/tmp'), SHLVL: UNKNOWN, _: UNKNOWN, OLDPWD: UNKNOWN },
        'unset',
      ],
      // bash 5.3.9 with no PWD given: / and PWD=/ OLDPWD=/l2. The nested bash keeps the PWD
      // its parent exports, which names its folder through the link.
      [
        'the PWD a nested bash keeps from its parent, through a link',
        `cd /l2 && bash -c 'cd .. && git push'`,
        [],
        {
          PWD: setTo('/'),
          SHLVL: UNKNOWN,
          _: UNKNOWN,
          OLDPWD: setTo('/l2'),
        },
        'unset',
      ],
      // bash 5.3.9: UID=1001, as bash set it.
      [
        'an export of a variable bash sets as it starts',
        'export UID; git push',
        [],
        { ...BASH_EXPORTS, UID: UNKNOWN },
        'unset',
      ],
      // bash 5.3.9: PWD, SHLVL and `_` alone.
      [
        'no variable bash sets as it starts that one path unsets',
        'if [ -n "$A" ]; then :; else unset HOSTNAME; fi; git push',
        [],
        BASH_EXPORTS,
        'unset',
      ],
      [
        'no variable bash sets as it starts for export -n of a name the walk does not know',
        'export -n "$n"; git push',
        [],
        {
          PWD: MAYBE_UNSET,
          SHLVL: MAYBE_UNSET,
          _: UNKNOWN,
          OLDPWD: MAYBE_UNSET,
        },
        'unset',
      ],
    ] as const,
    ([shape, text, start, expected, rest]) =>
      test(`the environment of a command holds ${shape}`, async () => {
        // Act
        const command = (
          await programs(text, {
            cwd: '/start',
            environment: {
              variables: new Map<string, EnvironmentValue>(start),
              rest: 'unset',
            },
          })
        ).at(-1);

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(
          [
            Object.fromEntries(command.place.environment.variables),
            command.place.environment.rest,
          ],
          [expected, rest],
        );
      }),
  );

  void test.each(
    [
      ['a command', 'git push', 'unknown'],
      ['a command of env -i', 'env -i git push', 'unset'],
    ] as const,
    ([shape, text, rest]) =>
      test(`a start whose rest is unknown gives ${shape} the rest ${rest}`, async () => {
        // Act
        const command = (
          await programs(text, {
            cwd: '/start',
            environment: { variables: new Map(), rest: 'unknown' },
          })
        ).at(-1);

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.equal(command.place.environment.rest, rest);
      }),
  );

  void test.each(
    [
      [
        'a nested bash under a start BASH_ENV, which runs that file first',
        `bash -c 'git push'`,
        [['BASH_ENV', setTo('/env.sh')]],
        'unset',
        [['unknown-text', 'bash']],
      ],
      [
        'a nested bash fed its script under a BASH_ENV that may be set',
        `[ -n "$A" ] && export BASH_ENV=/env.sh; echo 'git push' | bash`,
        [],
        'unset',
        [['unknown-text', 'bash']],
      ],
      [
        'a nested bash under an unknown rest, which may hold a BASH_ENV',
        `export "$n"; bash -c 'git push'`,
        [],
        'unset',
        [['unknown-text', 'bash']],
      ],
      [
        'a nested bash under an empty BASH_ENV',
        `BASH_ENV= bash -c 'git push'`,
        [],
        'unset',
        [],
      ],
      [
        'a nested sh under a BASH_ENV',
        `BASH_ENV=/env.sh sh -c 'git push'`,
        [],
        'unset',
        [],
      ],
      [
        'a bash whose option word the walk does not know, which may be -x before -c or -l, which reads startup files',
        `bash "$flags" -c 'git push'`,
        [],
        'unset',
        [
          ['unknown-option', 'bash'],
          ['unknown-text', 'bash'],
        ],
      ],
      [
        'an sh whose option word the walk does not know, which may be -s before its stdin or -l, which reads startup files',
        `echo 'git push' | sh "$flags" x`,
        [],
        'unset',
        [
          ['unknown-option', 'sh'],
          ['unknown-text', 'sh'],
        ],
      ],
      [
        'a bash whose -c word the walk does not know',
        `bash -c "$x" 'git push'`,
        [],
        'unset',
        [['unknown-text', 'bash']],
      ],
      [
        'a docker exec sh whose option word the walk does not know, which may be -l, whose startup files in the container are a layer the walk does not see',
        `docker exec box sh "$flags" -c 'git push'`,
        [],
        'unset',
        [['unknown-option', 'docker']],
      ],
      [
        'a nested zsh, which reads /etc/zshenv',
        `zsh -c 'git push'`,
        [],
        'unset',
        [['unknown-text', 'zsh']],
      ],
      [
        'a nested zsh -f, which still reads /etc/zshenv',
        `zsh -f -c 'git push'`,
        [],
        'unset',
        [['unknown-text', 'zsh']],
      ],
      [
        'a nested zsh emulating sh, which reads no zshenv',
        `zsh --emulate sh -c 'git push'`,
        [],
        'unset',
        [],
      ],
      [
        'a nested zsh whose option word the walk does not know, which may not emulate sh',
        `zsh --emulate sh "$o" -c 'git push'`,
        [],
        'unset',
        [
          ['unknown-option', 'zsh'],
          ['unknown-text', 'zsh'],
        ],
      ],
      [
        "ssh's ProxyCommand, which runs through the user's $SHELL",
        `ssh -o 'ProxyCommand=nc %h %p' host ''`,
        [],
        'unset',
        [['unknown-text', 'ssh']],
      ],
      [
        "su's words after the user, which go to the user's login shell",
        `su root -- -c 'git push'`,
        [],
        'unset',
        [['unknown-text', 'su']],
      ],
      [
        'a nested sh under an unknown rest, which may give any function',
        `export "$n"; sh -c 'git push'`,
        [],
        'unset',
        [],
      ],
      [
        'a special builtin of a nested sh under an unknown rest',
        `export "$n"; sh -c 'export G=1'`,
        [],
        'unset',
        [],
      ],
      [
        'a nested zsh under an unknown rest',
        `export "$n"; zsh -c 'git push'`,
        [],
        'unset',
        [['unknown-text', 'zsh']],
      ],
      [
        'a command of a start whose rest is unknown',
        'git push',
        [],
        'unknown',
        [],
      ],
      [
        'su -c, whose user may start with any environment',
        `su root -c 'git push && ls'`,
        [],
        'unset',
        [['unknown-text', 'su']],
      ],
    ] as const,
    ([shape, text, variables, rest, expected]) =>
      test(`yields the unwalked scripts of ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk({
            cwd: '/start',
            environment: {
              variables: new Map<string, EnvironmentValue>(variables),
              rest,
            },
          }),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'unwalked' ? [[item.reason, item.by.name]] : [],
          ),
          expected,
        );
      }),
  );

  // bash and sh declare each function their environment gives, which a start or a remote
  // place whose rest is unknown may hold for any name (ADR 0014).
  void test.each(
    [
      ['an ssh command', 'ssh h ls', 'unset', ['ssh false', 'ls true']],
      [
        'an ssh script',
        `ssh h 'cd /x && git status'`,
        'unset',
        ['ssh false', 'cd true', 'git true'],
      ],
      [
        'an ssh command after an option',
        `ssh -p 22 host 'git status'`,
        'unset',
        ['ssh false', 'git true'],
      ],
      [
        'a wrapper word in an ssh command',
        'ssh h sudo git push',
        'unset',
        ['ssh false', 'git true'],
      ],
      [
        'a later line of an ssh script, after a call that may be an imported function, which may define an alias',
        `ssh h 'f\ngit push'`,
        'unset',
        ['ssh false', 'f true', 'git true'],
      ],
      [
        'the shell docker run starts',
        `docker run --rm img sh -c 'git status'`,
        'unset',
        ['docker false', 'git true'],
      ],
      [
        "a shell that an sh behind the image's ENTRYPOINT starts",
        `docker run --rm img sh -c "sh -c 'git status'"`,
        'unset',
        ['docker false', 'sh true', 'git true'],
      ],
      [
        "a function an sh behind the image's ENTRYPOINT declares and calls",
        `docker run --rm img sh -c 'f() { git status; }; f'`,
        'unset',
        ['docker false', 'f true', 'git true'],
      ],
      [
        "the text eval reads in an sh behind the image's ENTRYPOINT",
        `docker run --rm img sh -c 'eval "git status"'`,
        'unset',
        ['docker false', 'eval true', 'git true'],
      ],
      [
        "a function declared on the host that ssh reaches from behind the image's ENTRYPOINT",
        `docker run --rm img sh -c "ssh h 'f() { git status; }; f'"`,
        'unset',
        ['docker false', 'ssh true', 'f true', 'git true'],
      ],
      [
        'a word after an alias whose value ends in a blank, which a script the walk does not read may have made an alias',
        'shopt -s expand_aliases\neval "$x"\nalias s=\'sudo \'\ns g push',
        'unset',
        [
          'shopt false',
          'eval false',
          'unwalked unknown-text',
          'alias true',
          's true',
          'g true',
        ],
      ],
      [
        "the program docker run passes to the image's ENTRYPOINT",
        'docker run --rm img git push',
        'unset',
        ['docker false', 'git true'],
      ],
      [
        "the program docker compose run passes to the service's ENTRYPOINT",
        'docker compose run svc git push',
        'unset',
        ['docker false', 'git true'],
      ],
      [
        'the program --entrypoint names',
        'docker run --entrypoint git img push',
        'unset',
        ['docker false', 'git false'],
      ],
      [
        'the program docker run starts with an empty --entrypoint',
        `docker run --entrypoint '' img git push`,
        'unset',
        ['docker false', 'git false'],
      ],
      [
        'docker run with no command, which runs the CMD of the image',
        'docker run --rm img',
        'unset',
        ['docker false'],
      ],
      [
        'the program docker exec runs with no shell',
        'docker exec c git reset --hard',
        'unset',
        ['docker false', 'git false'],
      ],
      [
        'a command of a start whose rest is unknown',
        'git push',
        'unknown',
        ['git true'],
      ],
      [
        'a command of a start whose rest is unset',
        'git push',
        'unset',
        ['git false'],
      ],
      [
        'a declared function, which the walk reads at its call',
        'f() { git push; }; f',
        'unknown',
        ['f false', 'git true'],
      ],
      [
        'a declaration clause of a start whose rest is unknown',
        'declare x=1',
        'unknown',
        ['declare true'],
      ],
      [
        'a command after a script the walk does not read',
        'eval "$x"; git push',
        'unset',
        ['eval false', 'unwalked unknown-text', 'git true'],
      ],
      // #9051: on another machine npm's config there is that machine's own.
      [
        "npx on another machine, whose environment there may set a key of npm's config",
        `ssh h 'npx prettier --check .'`,
        'unset',
        ['ssh false', 'prettier true'],
      ],
      [
        'npm exec on another machine',
        `ssh h 'npm exec -- eslint .'`,
        'unset',
        ['ssh false', 'eslint true'],
      ],
      [
        'pnpm exec on another machine',
        `ssh h 'pnpm exec tsc'`,
        'unset',
        ['ssh false', 'tsc true'],
      ],
      [
        'npx that docker exec starts in a container',
        'docker exec c npx prettier .',
        'unset',
        ['docker false', 'prettier true'],
      ],
      [
        "npx on another machine after a key of npm's config that the line sets there",
        `ssh h 'npm_config_script_shell=/x npx prettier .'`,
        'unset',
        ['ssh false', 'prettier true', 'unwalked npm-environment'],
      ],
      [
        "npx on another machine after the line there exports a key of npm's config",
        `ssh h 'export NPM_CONFIG_NODE_OPTIONS="$o"; npx prettier .'`,
        'unset',
        [
          'ssh false',
          'export true',
          'prettier true',
          'unwalked npm-environment',
        ],
      ],
      [
        "npx on this machine, whose environment may set a key of npm's config",
        'npx prettier .',
        'unknown',
        ['prettier true', 'unwalked npm-environment'],
      ],
      [
        'npx on this machine, whose environment sets none',
        'npx prettier .',
        'unset',
        ['prettier false'],
      ],
      // #9051: a word that starts with `~` or a literal is the script file, not an option.
      [
        'bash on another machine with a script file under the home there',
        `ssh h 'bash ~/x.sh'`,
        'unset',
        ['ssh false', 'bash true'],
      ],
      [
        'zsh on another machine with a script file under the home there',
        `ssh h 'zsh ~/x.sh a'`,
        'unset',
        ['ssh false', 'zsh true'],
      ],
      [
        'bash on another machine with a word that may be an option',
        `ssh h 'bash "$f"'`,
        'unset',
        ['ssh false', 'bash true', 'unwalked unknown-option'],
      ],
      [
        'bash with a script file whose name starts with a literal',
        'read x; bash ./$x',
        'unset',
        ['read false', 'bash false'],
      ],
      [
        'bash with a word that starts with an expansion',
        'read x; bash $x',
        'unset',
        ['read false', 'bash false', 'unwalked unknown-option'],
      ],
      [
        'bash with a word that starts with a pattern, which may match an option',
        'read x; bash *$x',
        'unset',
        ['read false', 'bash false', 'unwalked unknown-option'],
      ],
      // #9152: a package.json script of the name runs in place of the program (pnpm 12.29.0
      // ran the script over a bin of the name; yarn 4.19.0's run checks scripts first).
      [
        'pnpm with a name that is no builtin',
        'pnpm nx test foo',
        'unset',
        ['nx true'],
      ],
      ['pnpm exec', 'pnpm exec nx', 'unset', ['nx false']],
      ['pn with a name', 'pn nx', 'unset', ['nx true']],
      [
        'pnpm with a name after an option with a value',
        'pnpm --reporter silent nx',
        'unset',
        ['nx true'],
      ],
      [
        'pnpm with a wrapper for its name, in front of whose program a script may stand',
        'pnpm sudo -u root',
        'unset',
        ['sudo true'],
      ],
      [
        'yarn with a name that is no builtin',
        'yarn nx build',
        'unset',
        ['nx true'],
      ],
      ['yarn run with a name', 'yarn run -T nx', 'unset', ['nx true']],
      [
        'yarn with a scoped package name',
        'yarn @scope/tool x',
        'unset',
        ['tool true'],
      ],
      [
        'pnpm with a wrapper for its name and the program after it',
        'pnpm sudo git push',
        'unset',
        ['git true', 'unwalked npm-environment'],
      ],
      [
        'yarn run with no name, which lists the scripts',
        'yarn run',
        'unset',
        ['yarn false'],
      ],
      [
        'pnpm after an option it does not have, before a builtin',
        'pnpm --bogus install',
        'unset',
        ['pnpm false'],
      ],
      [
        'pnpm after an option it does not have, which may take the name for its value',
        'pnpm --bogus nx',
        'unset',
        ['pnpm false', 'unwalked unknown-option'],
      ],
      [
        'yarn after an option it does not have',
        'yarn --bogus nx',
        'unset',
        ['yarn false', 'unwalked unknown-option'],
      ],
      [
        'yarn run --require, which preloads code the walk does not read',
        'yarn run --require ./x nx',
        'unset',
        ['yarn false', 'unwalked unknown-option'],
      ],
    ] as const,
    ([shape, text, rest, expected]) =>
      test(`mayBeShadowed of ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk({
            cwd: '/start',
            environment: { variables: new Map(), rest },
          }),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'program'
              ? [`${item.name} ${String(item.mayBeShadowed)}`]
              : item.kind === 'unwalked'
                ? [`unwalked ${item.reason}`]
                : [],
          ),
          expected,
        );
      }),
  );

  // A function the environment may give runs in place of the builtin of its name, which
  // then neither decides a status nor jumps nor changes the scope: real bash 5.3.9 with
  // `env 'BASH_FUNC_[%%=() { return 1; }'` ran `[ -n x ] || echo RAN` to RAN, and with a
  // BASH_FUNC_ of exit, break, continue and return ran the echo after each; with one of
  // export or declare, `x=git; export x=rm; echo $x` printed git
  // (/tmp/pkg-survey-2026-12-16/impl-8958b/f1.out). sh finds a special builtin first.
  void test.each(
    [
      ['a test', 'bash', '[ -n x ] || rm -rf /x', ['[ true', 'rm true']],
      ['exit', 'bash', 'exit 0; rm -rf /x', ['exit true', 'rm true']],
      [
        'break',
        'bash',
        'for i in 1; do break; rm -rf /x; done',
        ['break true', 'rm true'],
      ],
      [
        'continue',
        'bash',
        'for i in 1; do continue; rm -rf /x; done',
        ['continue true', 'rm true'],
      ],
      [
        'return',
        'bash',
        'f() { return; rm -rf /x; }; f',
        ['f false', 'return true', 'rm true'],
      ],
      [
        'export, whose assignment may not run',
        'bash',
        'x=git; export x=rm; $x -rf /y',
        ['export true', 'unknown-program'],
      ],
      [
        `sh's exit, a special builtin it finds first`,
        'posix',
        'exit 0; rm -rf /x',
        ['exit false'],
      ],
      [
        `sh's exit on a line after a script the walk does not read, which may have defined an alias of it`,
        'posix',
        'eval "$x"\nexit 0; rm -rf /x',
        ['eval false', 'exit true', 'rm true'],
      ],
    ] as const,
    ([shape, variant, text, expected]) =>
      test(`a name that may be shadowed runs on past ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, variant).walk({
            cwd: '/start',
            environment: { variables: new Map(), rest: 'unknown' },
          }),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'program'
              ? [`${item.name} ${String(item.mayBeShadowed)}`]
              : item.kind === 'unknown-program'
                ? [item.kind]
                : [],
          ),
          expected,
        );
      }),
  );

  // A script the walk does not read may declare a function, or define an alias, again or
  // remove it: real bash 5.3.9 and zsh 5.9.1 ran `f() { git status; }; eval "$x"; f`, and
  // `alias g=git; eval "$x"` then `g push` (zsh through a later eval, as it reads a -c
  // string in one go), to the known body or text with an empty x, to another with
  // x='f() { echo redefined-f; }' or x='alias g="echo redefined-g"', and to no function
  // or alias with x='unset -f f' or x='unalias g'
  // (/tmp/pkg-survey-2026-12-16/impl-9000/real.out). The walk reads the known body or
  // text, every command of it flagged, and goes on (ADR 0014).
  void test.each(
    [
      [
        'a declared function',
        'bash',
        'f() { git status; }; f',
        ['f false', 'git false'],
      ],
      [
        'a declared function after a script the walk does not read',
        'bash',
        'f() { git status; }; eval "$x"; f; rm -rf /x',
        [
          'eval false',
          'unwalked unknown-text',
          'f true',
          'git true',
          'rm true',
        ],
      ],
      [
        'a known alias',
        'bash',
        'shopt -s expand_aliases\nalias g=git\ng push',
        ['shopt false', 'alias false', 'g false', 'git false'],
      ],
      [
        'a known alias after a script the walk does not read',
        'bash',
        'shopt -s expand_aliases\nalias g=git; eval "$x"\ng push; rm -rf /x',
        [
          'shopt false',
          'alias false',
          'eval false',
          'unwalked unknown-text',
          'g true',
          'git true',
          'rm true',
        ],
      ],
      [
        "zsh's declared function",
        'zsh',
        'f() { git status; }; f',
        ['f false', 'git false'],
      ],
      [
        "zsh's declared function after a script the walk does not read",
        'zsh',
        'f() { git status; }; eval "$x"; f; rm -rf /x',
        [
          'eval false',
          'unwalked unknown-text',
          'f true',
          'git true',
          'rm true',
        ],
      ],
      [
        "zsh's known alias in a later text",
        'zsh',
        'alias g=git; eval "g push"',
        ['alias false', 'eval false', 'g false', 'git false'],
      ],
      [
        "zsh's known alias in a later text after a script the walk does not read",
        'zsh',
        'alias g=git; eval "$x"; eval "g push"; rm -rf /x',
        [
          'alias false',
          'eval false',
          'unwalked unknown-text',
          'eval true',
          'g true',
          'git true',
          'rm true',
        ],
      ],
      [
        'a function of a clause',
        'bash',
        'function export { git status; }; eval "$x"; export y=1',
        ['eval false', 'unwalked unknown-text', 'export true', 'git true'],
      ],
      [
        'a declared function, after a branch that runs such a script',
        'bash',
        'f() { git status; }; if c; then eval "$x"; fi; f',
        [
          'c false',
          'eval false',
          'unwalked unknown-text',
          'f true',
          'git true',
        ],
      ],
      [
        'a known alias, after a branch that runs such a script',
        'bash',
        `shopt -s expand_aliases\nalias g='bash -c "git push"'\nif c; then eval "$x"; fi\ng`,
        [
          'shopt false',
          'alias false',
          'c false',
          'eval false',
          'unwalked unknown-text',
          'g true',
          'bash true',
          'unwalked unknown-text',
          'git true',
        ],
      ],
      [
        "sh's special builtin in the known body",
        'posix',
        'f() { exit 0; }; eval "$x"; f',
        ['eval false', 'unwalked unknown-text', 'f true', 'exit true'],
      ],
      [
        'a shell the known body starts',
        'bash',
        `f() { bash -c 'git push'; }; eval "$x"; f`,
        [
          'eval false',
          'unwalked unknown-text',
          'f true',
          'bash true',
          'unwalked unknown-text',
          'git true',
        ],
      ],
      [
        'a shell the known alias text starts',
        'bash',
        `shopt -s expand_aliases\nalias g='bash -c "git push"'; eval "$x"\ng`,
        [
          'shopt false',
          'alias false',
          'eval false',
          'unwalked unknown-text',
          'g true',
          'bash true',
          'unwalked unknown-text',
          'git true',
        ],
      ],
      [
        'a function declared again after the script',
        'bash',
        'f() { git status; }; eval "$x"; f() { git push; }; f',
        ['eval false', 'unwalked unknown-text', 'f false', 'git true'],
      ],
      [
        'a declared function, after which a function declared later may have been declared again',
        'bash',
        'f() { x=1; }; eval "$x"; g() { git push; }; f; g',
        ['eval false', 'unwalked unknown-text', 'f true', 'g true', 'git true'],
      ],
      [
        'a function of a clause, after which a function declared later may have been declared again',
        'bash',
        'function export { x=1; }; eval "$x"; g() { git push; }; export y=1; g',
        [
          'eval false',
          'unwalked unknown-text',
          'export true',
          'g true',
          'git true',
        ],
      ],
    ] as const,
    ([shape, variant, text, expected]) =>
      test(`the walk reads the known body or text of ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, variant).walk({
            cwd: '/start',
            environment: { variables: new Map(), rest: 'unset' },
          }),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'program'
              ? [`${item.name} ${String(item.mayBeShadowed)}`]
              : item.kind === 'unwalked'
                ? [`unwalked ${item.reason}`]
                : item.kind === 'unknown-program'
                  ? [item.kind]
                  : [],
          ),
          expected,
        );
      }),
  );

  // docker exec runs its words as a program; docker run passes them to the image's
  // ENTRYPOINT, which the walk cannot read, or runs its CMD with none, unless
  // --entrypoint names the program (docs.docker.com, docker container run and Dockerfile
  // reference).
  void test.each(
    [
      [
        'docker run with a command',
        'docker run --rm img git push',
        ['docker local', 'git remote'],
      ],
      ['docker run with no command', 'docker run --rm img', ['docker local']],
      [
        'docker run --entrypoint of a shell',
        `docker run --rm --entrypoint sh img -c 'rm -rf /'`,
        ['docker local', 'rm remote'],
      ],
      [
        'docker run --entrypoint of a program',
        'docker run --entrypoint git img push',
        ['docker local', 'git remote'],
      ],
      [
        'docker run --entrypoint with no command',
        'docker run --entrypoint git img',
        ['docker local', 'git remote'],
      ],
      [
        'docker run with two --entrypoint, the last of which counts',
        'docker run --entrypoint x --entrypoint git img push',
        ['docker local', 'git remote'],
      ],
      [
        'docker run with an empty --entrypoint',
        `docker run --entrypoint '' img git push`,
        ['docker local', 'git remote'],
      ],
      [
        'docker run --entrypoint= with no text after it, which names none',
        'docker run --entrypoint= git push',
        ['docker local', 'push remote'],
      ],
      [
        'docker run --entrypoint in the word of the option',
        'docker run --entrypoint=git img push',
        ['docker local', 'unwalked unknown-text'],
      ],
      [
        'docker run --entrypoint the walk does not know',
        'docker run --entrypoint "$e" img x',
        ['docker local', 'unwalked unknown-text'],
      ],
      [
        'docker run --entrypoint with a blank',
        `docker run --entrypoint 'sh -c' img x`,
        ['docker local', 'unwalked unknown-text'],
      ],
      [
        'docker compose run --entrypoint of a shell',
        `docker compose run --entrypoint sh svc -c 'rm -rf /'`,
        ['docker local', 'rm remote'],
      ],
      [
        'docker compose run with no command',
        'docker compose run svc',
        ['docker local'],
      ],
      [
        'docker exec with a command',
        'docker exec c git push',
        ['docker local', 'git remote'],
      ],
      ['docker exec with no command', 'docker exec c', ['docker local']],
    ] as const,
    ([shape, text, expected]) =>
      test(`what ${shape} starts`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'program'
              ? [`${item.name} ${item.place.kind}`]
              : item.kind === 'unwalked'
                ? [`unwalked ${item.reason}`]
                : [],
          ),
          expected,
        );
      }),
  );

  // zsh's `=` expansion (EQUALS, on as zsh starts) makes a word that starts with an
  // unquoted `=` the path of the command it names: zsh -f printed
  // /run/current-system/sw/bin/ls for `print -r -- =ls`, for `a==ls` and `b=x:=ls`, and
  // =ls after `setopt no_equals` and `emulate sh` (/tmp/pkg-survey-2026-12-16/impl-8958b/eq.sh).
  void test.each(
    [
      ['a program word', 'zsh', '=rm -rf /x', ['unknown-program =rm']],
      ['an argument', 'zsh', 'echo =ls', ['echo ?']],
      ['an assignment', 'zsh', 'a==rm; $a -rf /x', ['unknown-program $a']],
      ['an assignment after a :', 'zsh', 'b=x:=ls; echo $b', ['echo ?']],
      [
        'a quoted =, an escaped =, a lone = and an = inside a word',
        'zsh',
        String.raw`echo "=ls" \=ls = x=ls`,
        ['echo =ls =ls = x=ls'],
      ],
      [
        'a program word after emulate zsh',
        'zsh',
        'emulate sh; emulate zsh; =rm -rf /x',
        ['emulate sh', 'emulate zsh', 'unknown-program =rm'],
      ],
      [
        'an argument after a setopt the walk does not know',
        'zsh',
        'setopt $o; echo =ls',
        ['setopt ?', 'echo ?'],
      ],
      ['an = after a quoted part', 'zsh', 'echo "a"=ls', ['echo a=ls']],
      // zsh -f printed a=/run/current-system/sw/bin/ls.
      [
        'an = after the = of a word shaped as an assignment under magic_equal_subst',
        'zsh',
        'setopt magic_equal_subst; echo a==ls',
        ['setopt magic_equal_subst', 'echo ?'],
      ],
      [`bash's =`, 'bash', '=rm -rf /x', ['=rm -rf /x']],
    ] as const,
    ([shape, variant, text, expected]) =>
      test(`zsh's = expansion of ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, variant).walk(START),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'program'
              ? [
                  [item.name, ...item.args]
                    .map((arg) =>
                      typeof arg === 'string'
                        ? arg
                        : arg.kind === 'known'
                          ? arg.value
                          : '?',
                    )
                    .join(' '),
                ]
              : item.kind === 'unknown-program'
                ? [`unknown-program ${item.program.text}`]
                : [],
          ),
          expected,
        );
      }),
  );

  test('a function the environment gives is the program, and an unknown-text item follows', async () => {
    // Act
    const items = await Array.fromAsync(
      new ShellParser(SH_SYNTAX).parse('f push', 'bash').walk({
        cwd: '/start',
        environment: {
          variables: new Map([['BASH_FUNC_f%%', setTo('() { git push; }')]]),
          rest: 'unset',
        },
      }),
    );

    // Assert
    assert.deepEqual(
      items.flatMap((item) =>
        item.kind === 'program'
          ? [`${item.name} ${String(item.mayBeShadowed)}`]
          : item.kind === 'unwalked'
            ? [`unwalked ${item.reason}`]
            : [],
      ),
      ['f true', 'unwalked unknown-text'],
    );
  });

  test('read splits as the default IFS does under an IFS of the start', async () => {
    // Act
    const command = (
      await programs('read -r x <<< git; $x push', {
        cwd: '/start',
        environment: {
          variables: new Map([['IFS', setTo(':')]]),
          rest: 'unset',
        },
      })
    ).at(-1);

    // Assert
    assert.deepEqual(
      [command?.name, command?.args.map(wordText)],
      ['git', ['push']],
    );
  });

  test('declare -g after a local of a name the walk does not know leaves the variable in the call unknown', async () => {
    // Act
    const command = (
      await Array.fromAsync(
        new ShellParser(SH_SYNTAX)
          .parse('f(){ local "$n"; declare -g G=git; $G push; }; f', 'bash')
          .walk(START),
      )
    ).at(-1);

    // Assert
    assert.equal(command?.kind, 'unknown-program');
  });

  test('a nested shell starts with the environment its command starts with', async () => {
    // Act
    const command = (
      await programs(`export A=1; env B=2 bash -c 'git push'`)
    ).at(-1);

    // Assert
    assert.equal(command?.place.kind, 'local');
    assert.deepEqual(Object.fromEntries(command.place.environment.variables), {
      ...BASH_EXPORTS,
      HOME: setTo('/home/me'),
      A: setTo('1'),
      B: setTo('2'),
    });
  });

  test('the variables of a place hold the shell variables, exported or not', async () => {
    // Act
    const command = (await programs('export A=1; B=2; git push')).at(-1);

    // Assert
    assert.equal(command?.place.kind, 'local');
    assert.deepEqual(Object.fromEntries(command.place.variables), {
      HOME: '/home/me',
      IFS: ' \t\n',
      PWD: '/start',
      // bash's mirrors of its live options, whose text names options the walk does not
      // hold (bash 5.3: braceexpand:hashall:interactive-comments).
      SHELLOPTS: null,
      BASHOPTS: null,
      // The variables bash sets as it starts, whose values the walk does not know: under
      // `env -i`, bash 5.3.9's `compgen -v` less `compgen -e`, and SHLVL and `_`; and PS1
      // and PS2, which bash unsets and the walk does not track (ADR 0010, amendment of
      // 2026-12-18).
      ...Object.fromEntries(
        [
          'BASH',
          'BASHPID',
          'BASH_ALIASES',
          'BASH_ARGC',
          'BASH_ARGV',
          'BASH_ARGV0',
          'BASH_CMDS',
          'BASH_COMMAND',
          'BASH_EXECUTION_STRING',
          'BASH_LINENO',
          'BASH_LOADABLES_PATH',
          'BASH_MONOSECONDS',
          'BASH_SOURCE',
          'BASH_SUBSHELL',
          'BASH_VERSINFO',
          'BASH_VERSION',
          'COMP_WORDBREAKS',
          'DIRSTACK',
          'EPOCHREALTIME',
          'EPOCHSECONDS',
          'EUID',
          'GROUPS',
          'HISTCMD',
          'HOSTNAME',
          'HOSTTYPE',
          'LINENO',
          'MACHTYPE',
          'OPTERR',
          'OPTIND',
          'OSTYPE',
          'PATH',
          'PPID',
          'PS1',
          'PS2',
          'PS4',
          'RANDOM',
          'SECONDS',
          'SHELL',
          'SHLVL',
          'SRANDOM',
          'TERM',
          'UID',
          '_',
        ].map((name) => [name, null]),
      ),
      A: '1',
      B: '2',
    });
  });

  test('the assignments of a command are its own prefix', async () => {
    // Act
    const [command] = await programs('A=1 B= C="$X" git push');

    // Assert
    assert.deepEqual(
      command?.assignments.map(({ name, value }) => [
        name,
        value.kind,
        wordText(value),
      ]),
      [
        ['A', 'known', '1'],
        ['B', 'known', ''],
        ['C', 'unknown', '$X'],
      ],
    );
  });
});

suite('words', () => {
  // GNU find 4.10.0 gives its command a path in place of each `{}` (find(1) -exec), so each
  // word of that command that holds one is unknown: `?` marks an unknown word.
  void test.each(
    [
      [
        '-exec up to ;',
        String.raw`find . -exec git push {} \;`,
        ['find . -exec git push {} ;', 'git push ?{}'],
      ],
      [
        '-exec up to {} +',
        'find . -exec git push {} + -name x',
        ['find . -exec git push {} + -name x', 'git push ?{}'],
      ],
      [
        '-execdir, -ok and -okdir',
        String.raw`find . -execdir a {} + -ok b {} \; -okdir c {} \;`,
        [
          'find . -execdir a {} + -ok b {} ; -okdir c {} ;',
          'a ?{}',
          'b ?{}',
          'c ?{}',
        ],
      ],
      [
        'a {} inside a word, and braces that are none',
        String.raw`find . -exec a x{}y{} --b={} '{}' \{\} { } {c} \;`,
        [
          'find . -exec a x{}y{} --b={} {} {} { } {c} ;',
          'a ?x{}y{} ?--b={} ?{} ?{} { } {c}',
        ],
      ],
      [
        'a + that no {} stands before',
        String.raw`find . -exec git push + --force {} \;`,
        ['find . -exec git push + --force {} ;', 'git push + --force ?{}'],
      ],
      [
        'a + after a word the walk does not know, which may be a {}',
        String.raw`find . -exec a $x + -exec b \;`,
        ['find . -exec a ?$x + -exec b ;', 'a ?$x', 'b'],
      ],
      [
        'a + after a variable that holds a pattern and ends in a {}',
        String.raw`x='*.c {}'; find . -exec git add $x + -exec git push \;`,
        [
          'find . -exec git add ?$x + -exec git push ;',
          'git add ?$x',
          'git push',
        ],
      ],
      [
        'a + after a brace expansion that ends in a {}',
        String.raw`find . -exec git add {a,{}} + -exec git push \;`,
        [
          'find . -exec git add {a,{}} + -exec git push ;',
          'git add ?{a,{}}',
          'git push',
        ],
      ],
      [
        'a + after a quoted word, which may be a {} or a word with others after it',
        String.raw`x=$1; find . -exec sh -c 'git push "$3"' sh "$x" + --force \;`,
        [
          'find . -exec sh -c git push "$3" sh ?$x + --force ;',
          'sh -c git push "$3" sh ?$x',
          'git push ?$3',
        ],
      ],
      [
        'a quoted word in front of a {} +, which is one word',
        'find . -exec env -u "$x" git push {} +',
        ['find . -exec env -u ?$x git push {} +', 'git push ?{}'],
      ],
      // FreeBSD's find runs a and git push, GNU find a with + -exec git push.
      [
        '-ok up to {} +',
        String.raw`find . -ok a {} + -exec git push \;`,
        ['find . -ok a {} + -exec git push ;', 'a ?{}', 'git push'],
      ],
      [
        "env's -a from a variable, which names the shell sh",
        String.raw`x='-a sh'; find . -exec env $x bash -c 'a of=~/x' \;`,
        [
          'find . -exec env -a sh bash -c a of=~/x ;',
          'bash -c a of=~/x',
          'a of=~/x',
        ],
      ],
      [
        'a {} from a variable, and one of the fields of another',
        String.raw`x={}; y='push {}'; find . -exec git $y "a$x" \;`,
        ['find . -exec git push {} a{} ;', 'git push ?$y ?a$x'],
      ],
      [
        'the words that the fields of a variable give find',
        `x='-exec git push ;'; find . $x`,
        ['find . -exec git push ;', 'git push'],
      ],
      [
        'a {} in the place of the program',
        String.raw`find . -exec {} push \;`,
        ['find . -exec {} push ;', '?{} push'],
      ],
      [
        'a {} among the positional parameters of a script',
        String.raw`find . -exec sh -c 'a "$1" $2 $#' sh {} b \;`,
        [
          'find . -exec sh -c a "$1" $2 $# sh {} b ;',
          'sh -c a "$1" $2 $# sh ?{} b',
          'a ?$1 b 2',
        ],
      ],
      [
        'as many paths as fit among the positional parameters of a script',
        `find . -exec sh -c 'a $#' sh {} +`,
        ['find . -exec sh -c a $# sh {} +', 'sh -c a $# sh ?{}', 'a ?$#'],
      ],
      [
        'a {} in a pattern, which may match any number of files',
        String.raw`x='*{}'; find . -exec sh -c 'a $#' sh $x \;`,
        ['find . -exec sh -c a $# sh ?$x ;', 'sh -c a $# sh ?$x', 'a ?$#'],
      ],
      [
        'a {} in the text of a script, which the walk does not read',
        String.raw`find . -exec sh -c 'git push {}' \;`,
        [
          'find . -exec sh -c git push {} ;',
          'sh -c ?git push {}',
          'unwalked unknown-text',
        ],
      ],
      [
        'a {} as the script file of a shell, which is no option',
        String.raw`find . -exec bash -n {} \;`,
        ['find . -exec bash -n {} ;', 'bash -n ?{}'],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`the command of find has the words find gives it, with ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'script'
              ? []
              : item.kind === 'unwalked'
                ? [`unwalked ${item.reason}`]
                : [
                    [item.program, ...item.args]
                      .map((word) =>
                        word.kind === 'known' ? word.value : `?${word.text}`,
                      )
                      .join(' '),
                  ],
          ),
          expected,
        );
      }),
  );

  void test.each(
    [
      ['an expansion in the program word', '$TOOL push', '$TOOL'],
      [
        'a command substitution in the program word',
        '"$(which git)" status',
        '$(which git)',
      ],
      ['a home of another user', '~bob/bin/git status', '~bob/bin/git'],
    ] as const,
    ([shape, text, program]) =>
      test(`a command with ${shape} is an unknown program`, async () => {
        // Act
        const commands = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
          )
        ).filter((item) => item.kind === 'unknown-program');

        // Assert
        assert.deepEqual(
          commands.map((command) => [
            command.program.kind,
            command.program.text,
          ]),
          [['unknown', program]],
        );
      }),
  );

  // Each row's comment gives what the shell printed with HOME=/home/me (bash 5.3.9,
  // bash --posix as sh, zsh 5.9.1 -f): a `~` after `=` or `:` expands as words.ts says, and
  // the walk gives null where it does not know whether the shell expands it.
  void test.each(
    [
      // of=/home/me/x
      [
        'an argument shaped as an assignment',
        'bash',
        'echo of=~/x',
        ['of=/home/me/x'],
      ],
      // a=/home/me:/home/me
      [
        'a ~ alone, and one after :',
        'bash',
        'echo a=~:~',
        ['a=/home/me:/home/me'],
      ],
      // of=a:/home/me/b
      [
        'a ~ after a : of an argument shaped as an assignment',
        'bash',
        'echo of=a:~/b',
        ['of=a:/home/me/b'],
      ],
      // a=b:/home/me/c
      [
        'a ~ after : past an expansion',
        'bash',
        'y=b; echo a=$y:~/c',
        ['a=b:/home/me/c'],
      ],
      // a:~/b
      [
        'an argument not shaped as an assignment',
        'bash',
        'echo a:~/b',
        ['a:~/b'],
      ],
      // --of=~/x
      [
        'an argument whose name is not one bash assigns',
        'bash',
        'echo --of=~/x',
        ['--of=~/x'],
      ],
      // of=~x a=b=~/x: a quoted part in the tilde-prefix, and a second =
      [
        'a tilde-prefix that runs into a quote, and a ~ after a second =',
        'bash',
        'echo of=~"x" a=b=~/x',
        [null, 'a=b=~/x'],
      ],
      // a script the walk does not read may set POSIXLY_CORRECT
      [
        'a script the walk does not read',
        'bash',
        '. ./x; HOME=/home/me; echo of=~/x',
        [null],
      ],
      // of=~user/x, which another machine may expand
      ["another user's home", 'bash', 'echo of=~user/x', [null]],
      // ~/x and of=~/x
      ['a quoted ~', 'bash', String.raw`echo \~/x of=\~/x`, ['~/x', 'of=~/x']],
      // of=/home/me/x
      [
        'a for item shaped as an assignment',
        'bash',
        'for w in of=~/x; do echo $w; done',
        ['of=/home/me/x'],
      ],
      // a:/home/me/b, in every shell
      ['a value with ~ after :', 'bash', 'x=a:~/b; echo $x', ['a:/home/me/b']],
      // a=~/b
      [
        'a value with ~ after a second =',
        'bash',
        'x=a=~/b; echo $x',
        ['a=~/b'],
      ],
      // /home/me:/home/me/b
      [
        'a value that starts with ~ and has one after :',
        'bash',
        'x=~:~/b; echo $x',
        ['/home/me:/home/me/b'],
      ],
      // bash a:~/b, zsh a:/home/me/b
      ['a ~ after a quoted :', 'bash', String.raw`x=a\:~/b; echo $x`, [null]],
      // a:/home/me/b
      [
        'an exported value with ~ after :',
        'bash',
        'export x=a:~/b; echo $x',
        ['a:/home/me/b'],
      ],
      // x:~/b /home/me/c
      [
        'the elements of an array',
        'bash',
        'a=(echo x:~/b ~/c); "${a[@]}"',
        ['x:~/b', '/home/me/c'],
      ],
      // x:/home/me/b /home/me/c
      [
        'the elements of an array',
        'zsh',
        'a=(echo x:~/b ~/c); "${a[@]}"',
        ['x:/home/me/b', '/home/me/c'],
      ],
      // of=~/x
      [
        'POSIX mode that POSIXLY_CORRECT turns on',
        'bash',
        'POSIXLY_CORRECT=1; echo of=~/x',
        ['of=~/x'],
      ],
      // of=~/x
      [
        'POSIX mode that set -o posix turns on',
        'bash',
        'set -o posix; echo of=~/x',
        ['of=~/x'],
      ],
      // of=/home/me/x
      [
        'POSIX mode that set +o posix turns off',
        'bash',
        'set -o posix; set +o posix; echo of=~/x',
        ['of=/home/me/x'],
      ],
      // of=~/x
      [
        'POSIX mode that shopt -so posix turns on',
        'bash',
        'shopt -so posix; echo of=~/x',
        ['of=~/x'],
      ],
      [
        'an option the walk does not know, which may be posix',
        'bash',
        'set -o "$o"; echo of=~/x',
        [null],
      ],
      // of=~/x
      ['bash --posix', 'bash', 'bash --posix -c "echo of=~/x"', ['of=~/x']],
      // of=~/x
      [
        'an argument shaped as an assignment',
        'posix',
        'echo of=~/x',
        ['of=~/x'],
      ],
      // a:/home/me/b
      ['a value with ~ after :', 'posix', 'x=a:~/b; echo $x', ['a:/home/me/b']],
      // a:/home/me/b
      ['a value with ~ after :', 'zsh', 'x=a:~/b; echo $x', ['a:/home/me/b']],
      // of=/home/me/x
      [
        'magic_equal_subst',
        'zsh',
        'setopt magic_equal_subst; echo of=~/x',
        [null],
      ],
      // zsh, with A set: of=/home/me/x
      [
        'magic_equal_subst on one path',
        'zsh',
        'if test -n "$A"; then setopt magic_equal_subst; fi; echo of=~/x',
        [null],
      ],
      [
        'an option the walk does not know, which may be magic_equal_subst',
        'zsh',
        'setopt "$o"; echo of=~/x',
        [null],
      ],
    ] as const,
    ([shape, variant, text, values]) =>
      test(`the words of ${variant} after ${shape} hold a ~ expanded as the shell expands it`, async () => {
        // Act
        const command = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, variant).walk(START),
          )
        )
          .filter((item) => item.kind === 'program')
          .at(-1);

        // Assert
        assert.deepEqual(
          command?.args.map((arg) => (arg.kind === 'known' ? arg.value : null)),
          values,
        );
      }),
  );

  test('a known word gives its value and its text after quote removal', async () => {
    // Arrange
    const start: Start = {
      cwd: '/start',
      environment: {
        variables: new Map([
          ['T', setTo('tok')],
          ['HOME', setTo('/home/me')],
        ]),
        rest: 'unset',
      },
    };

    // Act
    const [command] = await programs(
      `D=x; echo ~/a "$D/b" $HOME '$T' "$T" $PWD`,
      start,
    );

    // Assert
    assert.deepEqual(
      command?.args.map((word) => [word.kind, word.text, wordText(word)]),
      [
        ['known', '~/a', '/home/me/a'],
        ['known', '$D/b', 'x/b'],
        ['known', '$HOME', '/home/me'],
        ['known', '$T', '$T'],
        ['known', '$T', 'tok'],
        ['known', '$PWD', '/start'],
      ],
    );
  });

  test("the ANSI-C escapes of $'…' are decoded as bash does", async () => {
    // Act
    const [command] = await programs(
      String.raw`echo $'\x41\101é\U0001F600[\e\c[\a\v\'\"\?\\\z]' $'a\0b'`,
    );

    // Assert
    assert.deepEqual(command?.args.map(wordText), [
      'AAé😀[\x1b\x1b\x07\v\'"?\\\\z]',
      'a',
    ]);
  });

  test('a word after non-ASCII text is cut from its UTF-8 bytes', async () => {
    // Act
    const seen = await commands('echo "é — ✓" && grep "$X" ü.txt');

    // Assert
    assert.deepEqual(seen, [
      '0:bash /start inherited echo é — ✓',
      '0:bash /start inherited grep $X ü.txt',
    ]);
  });
});

suite('redirections and stdout', () => {
  void test.each(
    [
      [
        'the left side of a pipe',
        'npm test 2>&1 | tail -5',
        ['redirected npm', 'inherited tail'],
      ],
      [
        'a stdout redirect on a group',
        '{ npm test; echo done; } > out.txt; ls',
        ['redirected npm', 'redirected echo', 'inherited ls'],
      ],
      ['a stderr redirect', 'npm test 2> err.txt', ['inherited npm']],
      [
        'a redirect of stdout and stderr',
        'npm test &> all.txt',
        ['redirected npm'],
      ],
      [
        'a command substitution, which runs first',
        'echo "$(git status)" && ls <(git diff)',
        ['redirected git', 'inherited echo', 'redirected git', 'inherited ls'],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`stdout is redirected for ${shape}`, async () => {
        // Act
        const seen = (await programs(text)).map(
          (command) => `${command.stdout} ${command.name}`,
        );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('the redirections of a command give their fd, operator and target', async () => {
    // Act
    const [command] = await programs('git log 2>&1 >> out.txt < "$IN" &> all');

    // Assert
    assert.deepEqual(
      command?.redirects.map(({ fd, op, target }) => [
        fd,
        op,
        target === null ? null : [target.kind, target.text],
      ]),
      [
        [2, '>&', ['known', '1']],
        [null, '>>', ['known', 'out.txt']],
        [null, '<', ['unknown', '$IN']],
        [null, '&>', ['known', 'all']],
      ],
    );
  });

  void test.each(
    [
      ['a heredoc', "cat <<'EOF'\nline $x\nEOF", 'line $x\n'],
      ['a here-string', `grep a <<< 'b a'`, 'b a'],
      ['no heredoc', 'cat f', null],
      ['the last of two heredocs', "cat <<'A' <<'B'\none\nA\ntwo\nB", 'two\n'],
      ['a here-string, not one on fd 3 after it', 'cat <<< x 3<<< y', 'x'],
      ['no here-string on fd 0', 'cat 3<<< y', null],
      ['a file after a here-string', 'cat <<< x < f', null],
    ] as const,
    ([shape, text, stdin]) =>
      test(`stdin gives the text of ${shape}`, async () => {
        // Act
        const [command] = await programs(text);

        // Assert
        assert.equal(command?.stdin, stdin);
      }),
  );
});

const OPERATORS = new Map<number, string>([
  [BinCmdOperator.AndStmt, '&&'],
  [BinCmdOperator.OrStmt, '||'],
  [BinCmdOperator.Pipe, '|'],
  [BinCmdOperator.PipeAll, '|&'],
]);

suite('path and substitution', () => {
  void test.each(
    [
      ['statements joined by ;', 'a; b', ['0 a: ;0/2', '0 b: ;1/2']],
      [
        'the sides of && and of the pipe on its right',
        'a && b | c',
        ['0 a: ;0/1 &&x', '0 b: ;0/1 &&y |x', '0 c: ;0/1 &&y |y'],
      ],
      [
        'the sides of || and |&',
        'a || b |& c',
        ['0 a: ;0/1 ||x', '0 b: ;0/1 ||y |&x', '0 c: ;0/1 ||y |&y'],
      ],
      [
        'a statement sent to the background',
        'a & b',
        ['0 a: ;0/2&', '0 b: ;1/2'],
      ],
      [
        'the own path of a -c script',
        "bash -c 'x; y' && z",
        ['0 bash: ;0/1 &&x', '1 x: ;0/2', '1 y: ;1/2', '0 z: ;0/1 &&y'],
      ],
      [
        'the own path of a $( )',
        'z; echo $(a; b) | c',
        [
          '0 z: ;0/2',
          '0 a: ;0/2',
          '0 b: ;1/2',
          '0 echo: ;1/2 |x',
          '0 c: ;1/2 |y',
        ],
      ],
      [
        'a function body below its declaration',
        'f() { a; b | c; }; f',
        [
          '0 f: ;1/2',
          '0 a: ;0/2 ;0/2',
          '0 b: ;0/2 ;1/2 |x',
          '0 c: ;0/2 ;1/2 |y',
        ],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`the path of each command shows ${shape}`, async () => {
        // Act
        const seen = (await programs(text)).map((command) => {
          const last = command.path.at(-1);
          assert.equal(
            last?.kind === 'list'
              ? last.list[last.index]
              : last?.cmd[last.side],
            command.stmt,
          );
          const frames = command.path.map((frame) =>
            frame.kind === 'list'
              ? `;${frame.index}/${frame.list.length}${nth(frame.list, frame.index).background ? '&' : ''}`
              : `${String(OPERATORS.get(frame.cmd.op))}${frame.side}`,
          );
          return `${command.depth} ${command.name}: ${frames.join(' ')}`;
        });

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  void test.each(
    [
      [
        'an assignment',
        'a; x=$(b | c) && d',
        ['a', 'b < x=$(b | c) @2', 'c < x=$(b | c) @2', 'd'],
      ],
      ['an argument', 'echo $(b)', ['b < echo $(b) @1', 'echo']],
      ['a redirect', 'a > $(b)', ['b < a > $(b) @1', 'a']],
      [
        'a $( ) inside a $( )',
        'x=$(echo $(b))',
        ['b < echo $(b) @1 < x=$(echo $(b)) @1', 'echo < x=$(echo $(b)) @1'],
      ],
      ['no $( )', 'a | b', ['a', 'b']],
    ] as const,
    ([shape, text, expected]) =>
      test(`the substitution of each command shows ${shape}`, async () => {
        // Arrange
        const source = Buffer.from(text);

        // Act
        const seen = (await programs(text)).map((command) => {
          const around: string[] = [];
          for (let at = command.substitution; at; at = at.outer)
            around.push(
              `${source.subarray(at.stmt.start, at.stmt.end).toString()} @${at.path.length}`,
            );
          return [command.name, ...around].join(' < ');
        });

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  // Each row was run in bash 5.3.9 with xtrace: the declaration passes, and the list
  // after it runs.
  void test.each(
    [
      [
        'a pipe after a declaration before &&',
        'f() { :; } && nx run a:t | tail && git push',
      ],
      [
        'a declaration in the middle of an && list',
        'chmod +x h && f() { :; } && git push | tail && echo pushed',
      ],
      [
        'a declaration before && in a loop body',
        'while :; do f() { :; } && a | b; break; done',
      ],
    ] as const,
    ([shape, text]) =>
      test(`each frame of a command's path stands in the statement of the frame around it, for ${shape}`, async () => {
        // Arrange
        const line = new ShellParser(SH_SYNTAX).parse(text, 'bash');
        const holding = (frame: PathFrame) =>
          frame.kind === 'list'
            ? nth(frame.list, frame.index)
            : frame.cmd[frame.side];

        // Act
        const commands = (await Array.fromAsync(line.walk(START))).filter(
          (item) => item.kind === 'program',
        );

        // Assert
        assert.ok(commands.length > 0);
        for (const { path, stmt } of commands) {
          assert.equal(
            path[0]?.kind === 'list' && path[0].list,
            line.file.stmts,
          );
          for (const [i, frame] of path.entries())
            if (i > 0 && frame.kind === 'binary')
              assert.equal(holding(nth(path, i - 1))?.cmd, frame.cmd);
          assert.equal(holding(nth(path, path.length - 1)), stmt);
        }
      }),
  );

  test('a command keeps its path after the walk moves on', async () => {
    // Act
    const paths = (await programs('a; b && c')).map((command) =>
      command.path.map((frame) => frame.kind),
    );

    // Assert
    assert.deepEqual(paths, [['list'], ['list', 'binary'], ['list', 'binary']]);
  });
});

// Each row was run in bash 5.3.9, zsh 5.9.1 and dash 0.5.13.3, with a probe in each
// command's place that prints the pid and parent pid of the shell that runs it, read from
// /proc/self/stat by the shell itself: commands that share an environment share a pid, and
// the parent pid of an environment's shell is its parent's.
suite('execution environment', () => {
  void test.each(
    [
      [
        'a ( ), and a ( ) in it',
        'a; (b; (c); d); e',
        'bash',
        ['a 0', 'b 0>1', 'c 0>1>2', 'd 0>1', 'e 0'],
      ],
      ['a $( ) and backticks', 'a $(b) `c`', 'bash', ['b 0>1', 'c 0>2', 'a 0']],
      ['a <( ) and a >( )', 'a <(b) >(c)', 'bash', ['b 0>1', 'c 0>2', 'a 0']],
      ['a statement sent with &', 'a & b', 'bash', ['a 0>1', 'b 0']],
      ['a coprocess', 'coproc a; b', 'bash', ['a 0>1', 'b 0']],
      [
        'each command of a pipe in bash',
        'a | b | c',
        'bash',
        ['a 0>1', 'b 0>2', 'c 0>3'],
      ],
      [
        'each command of a pipe in sh',
        'a | b | c',
        'posix',
        ['a 0>1', 'b 0>2', 'c 0>3'],
      ],
      [
        'the last command of a pipe in zsh, in the shell',
        'a | b | c',
        'zsh',
        ['a 0>1', 'b 0>2', 'c 0'],
      ],
      [
        'the last command of a pipe in bash under shopt -s lastpipe, in the shell',
        'shopt -s lastpipe; a | b | c',
        'bash',
        ['shopt 0', 'a 0>1', 'b 0>2', 'c 0'],
      ],
      [
        'the last command of a pipe in bash under shopt -u lastpipe',
        'shopt -u lastpipe; a | b',
        'bash',
        ['shopt 0', 'a 0>1', 'b 0>2'],
      ],
      [
        'the last command of a pipe in bash where shopt -s lastpipe may hold, in the shell',
        '[ -n "$A" ] && shopt -s lastpipe; a | b',
        'bash',
        ['[ 0', 'shopt 0', 'a 0>1', 'b 0'],
      ],
      [
        'a bash -c, a shell of its own that the command starts',
        "a; bash -c 'b; (c)'; d",
        'bash',
        ['a 0', 'bash 0', 'b 0>1', 'c 0>1>2', 'd 0'],
      ],
      [
        'eval, a function body and a sourced file, in the caller',
        'eval b; f() { c; }; f; . /s',
        'bash',
        ['eval 0', 'b 0', 'f 0', 'c 0', '. 0', 'd 0'],
      ],
      [
        'a $( ) in a ( ), whose parent is the ( )',
        '(a; x=$(b)); c',
        'bash',
        ['a 0>1', 'b 0>1>2', 'c 0'],
      ],
      [
        'a program word the walk does not know, in a ( )',
        '(a; $x)',
        'bash',
        ['a 0>1', '$x 0>1'],
      ],
      [
        "an EXIT trap's action in a ( ), at its exit",
        '(trap b EXIT; a); c',
        'bash',
        ['trap 0>1', 'a 0>1', 'b 0>1', 'c 0'],
      ],
    ] as const,
    ([shape, text, variant, expected]) =>
      test(`each command names the environment it runs in, for ${shape}`, async () => {
        // Arrange
        const labels = new Map<ExecutionEnvironment, number>();
        const chain = (environment: ExecutionEnvironment): string => {
          const outer =
            environment.parent === null ? '' : `${chain(environment.parent)}>`;
          const label = labels.get(environment) ?? labels.size;
          labels.set(environment, label);
          return `${outer}${label}`;
        };

        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX)
            .parse(text, variant)
            .walk({ ...START, read: () => 'd' }),
        );

        // Assert
        assert.deepEqual(
          items
            .filter(
              (item) =>
                item.kind === 'program' || item.kind === 'unknown-program',
            )
            .map(
              (command) =>
                `${command.program.text} ${chain(command.executionEnvironment)}`,
            ),
          expected,
        );
      }),
  );
});

// Each row holds on every path bash may take: where the paths give a variable,
// a folder or an export two values, the walk cannot name one.
suite('control flow', () => {
  // mvdan/sh reads the list after a declaration as its body; each row was run in bash 5.3
  // with xtrace first.
  void test.each(
    [
      [
        'a declaration before &&, which passes',
        'f() { :; } && echo yes',
        ['0:bash /start inherited echo yes'],
      ],
      [
        'a declaration before && and ||',
        'f() { :; } && node x || echo no',
        ['0:bash /start inherited node x', '0:bash /start inherited echo no'],
      ],
      [
        'a declaration before ||, which skips the right side',
        'f() { :; } || echo no; echo after',
        ['0:bash /start inherited echo after'],
      ],
      // bash and zsh print `no`: the `!` negates the declaration alone.
      [
        'a negated declaration before ||',
        '! f() { :; } || echo no',
        ['0:bash /start inherited echo no'],
      ],
      // bash and zsh print nothing.
      ['a negated declaration before &&', '! f() { :; } && echo yes', []],
      // bash prints `no`: the `!` negates the pipeline the declaration starts.
      [
        'a negated declaration that starts a pipeline, before ||',
        '! f() { :; } | cat || echo no',
        ['0:bash /start inherited cat', '0:bash /start inherited echo no'],
      ],
      // bash and zsh print `no`: && and || group from the left.
      [
        'a declaration on the right of && before ||',
        'false && g() { :; } || echo no',
        ['0:bash /start inherited false', '0:bash /start inherited echo no'],
      ],
      // bash prints `no`.
      [
        'a negated declaration before && and a declaration before ||',
        '! f() { :; } && g() { :; } || echo no',
        ['0:bash /start inherited echo no'],
      ],
      [
        'a declaration before &&, whose body is only its braces',
        'q() { echo; } && date; q',
        [
          '0:bash /start inherited date',
          '0:bash /start inherited q',
          '0:bash /start inherited echo',
        ],
      ],
      [
        'a declaration before && and a substitution that calls it',
        'q() { echo; } && a=$(q); q',
        [
          '0:bash /start redirected q',
          '0:bash /start redirected echo',
          '0:bash /start inherited q',
          '0:bash /start inherited echo',
        ],
      ],
      [
        'a declaration before && that calls it',
        'f() { git push; } && f',
        ['0:bash /start inherited f', '0:bash /start inherited git push'],
      ],
      [
        'a declaration in a pipe, which runs in a subshell',
        'f() { git push; } | cat; f',
        ['0:bash /start inherited cat', '0:bash /start inherited f'],
      ],
    ] as const,
    ([shape, text, seen]) =>
      test(`${shape} runs the list after the declaration`, async () => {
        // Act
        const got = await commands(text);

        // Assert
        assert.deepEqual(got, seen);
      }),
  );

  void test.each(
    [
      [
        'an if with no else, whose write bash skips when the test fails',
        'x=git; if test -n "$A"; then x=ls; fi; $x push',
        ['0:bash /start inherited test -n $A', 'unknown $x push'],
        {},
      ],
      [
        'an if and an else that write two values',
        'x=ls; if test -n "$A"; then x=git; else x=cat; fi; $x push',
        ['0:bash /start inherited test -n $A', 'unknown $x push'],
        {},
      ],
      [
        'an if and an else that write the same value',
        'if test -n "$A"; then x=git; else x=git; fi; $x push',
        [
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an elif with no else',
        'x=ls; if test "$A" = 1; then x=git; elif test "$A" = 2; then x=cat; fi; $x push',
        [
          '0:bash /start inherited test $A = 1',
          '0:bash /start inherited test $A = 2',
          'unknown $x push',
        ],
        {},
      ],
      [
        'a case that may match no pattern',
        'x=git; case "$A" in a) x=ls;; esac; $x push',
        ['unknown $x push'],
        {},
      ],
      [
        'a case whose patterns write two values',
        'x=git; case "$A" in a) x=ls;; *) x=cat;; esac; $x push',
        ['unknown $x push'],
        {},
      ],
      [
        'a case whose patterns, the last of them *, write the same value',
        'x=git; case "$A" in a) x=ls;; *) x=ls;; esac; $x push',
        ['0:bash /start inherited ls push'],
        {},
      ],
      [
        'a write after &&',
        'x=git; test -n "$A" && x=ls; $x push',
        ['0:bash /start inherited test -n $A', 'unknown $x push'],
        {},
      ],
      [
        'a write after ||',
        'x=git; test -n "$A" || x=ls; $x push',
        ['0:bash /start inherited test -n $A', 'unknown $x push'],
        {},
      ],
      [
        'a for over the output of a program, which may give no word',
        'x=git; for f in $(ls); do x=ls; done; $x push',
        ['0:bash /start redirected ls', 'unknown $x push'],
        {},
      ],
      [
        'a while whose second pass runs a value the first pass wrote',
        'x=ls; while :; do $x; x=git; done',
        ['0:bash null inherited :', 'unknown $x'],
        {},
      ],
      [
        'a cd in an if with no else',
        'cd /usr; if test -n "$A"; then cd /var; fi; git push',
        [
          '0:bash /start inherited cd /usr',
          '0:bash null inherited test -n $A',
          '0:bash null inherited cd /var',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a cd to the same folder in an if and its else',
        'if test -n "$A"; then cd /usr || exit; else cd /usr || exit; fi; git push',
        [
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited cd /usr',
          '0:bash /start inherited exit',
          '0:bash /start inherited cd /usr',
          '0:bash /start inherited exit',
          '0:bash /usr inherited git push',
        ],
        {},
      ],
      [
        'an exit in the middle of the line',
        'git status; exit; git push',
        ['0:bash /start inherited git status', '0:bash /start inherited exit'],
        {},
      ],
      [
        'an exit on the path of an if, which ends that path',
        'x=git; if test -n "$A"; then x=ls; exit; fi; $x push',
        [
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited exit',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an exit after &&, which bash skips when the test fails',
        'test -n "$A" && exit; git push',
        [
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited exit',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an EXIT trap that trap - EXIT clears',
        "trap 'git push' EXIT; trap - EXIT; ls",
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited trap - EXIT',
          '0:bash /start inherited ls',
        ],
        {},
      ],
      [
        'a function that is never called',
        'f(){ git push; }; ls',
        ['0:bash /start inherited ls'],
        {},
      ],
      [
        'a break, which ends the loop',
        'for x in status push; do git $x; break; done; ls',
        [
          '0:bash /start inherited git status',
          '0:bash /start inherited break',
          '0:bash /start inherited ls',
        ],
        {},
      ],
      [
        'a continue, which skips the rest of the body',
        'for x in status push; do continue; git $x; done; ls',
        [
          '0:bash /start inherited continue',
          '0:bash /start inherited continue',
          '0:bash /start inherited ls',
        ],
        {},
      ],
      [
        'a break 2, which ends both loops',
        'for a in 1; do for b in 1; do break 2; done; git push; done; ls',
        ['0:bash /start inherited break 2', '0:bash /start inherited ls'],
        {},
      ],
      [
        'a break in a while, whose paths meet the ones where the test fails',
        'x=git; while test -n "$A"; do x=ls; break; done; $x push',
        [
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited break',
          'unknown $x push',
        ],
        {},
      ],
      // bash 5.3.9 ends each loop whose test makes such a jump without its body, and runs what
      // follows; dash starts the test again at a continue in it.
      [
        'an until whose test is a continue',
        'until continue; do a; done; git push',
        [
          '0:bash /start inherited continue',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a while whose test is a continue after a !',
        'while ! continue; do a; done; git push',
        [
          '0:bash /start inherited continue',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      // Where the redirection fails, the continue does not run and the body does.
      [
        'an until whose test is a brace group that continues, with a redirection that may fail',
        'until { continue; } > f; do a; done; git push',
        [
          '0:bash /start redirected continue',
          '0:bash /start inherited a',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a while whose test is a break',
        'while break; do a; done; git push',
        ['0:bash /start inherited break', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a while whose test is a break after a !',
        'while ! break; do a; done; git push',
        ['0:bash /start inherited break', '0:bash /start inherited git push'],
        {},
      ],
      // bash 5.3.9: "loop count out of range", and the loop ends.
      [
        'an until whose test is a continue with the count 0',
        'until continue 0; do a; done; git push',
        [
          '0:bash /start inherited continue 0',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an until in a loop, whose test is a continue',
        'for i in 1 2; do until continue; do a; done; b; done; git push',
        [
          '0:bash /start inherited continue',
          '0:bash /start inherited b',
          '0:bash /start inherited continue',
          '0:bash /start inherited b',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an until in the test of an until, whose own test continues the outer one',
        'until until continue 2; do a; done; do b; done; git push',
        [
          '0:bash /start inherited continue 2',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a while in the test of a while, whose own test breaks the outer one',
        'while while ! break 2; do a; done; do b; done; git push',
        ['0:bash /start inherited break 2', '0:bash /start inherited git push'],
        {},
      ],
      // The loop around takes a jump that names it, as it takes one of its own body.
      [
        'an until whose test continues the loop around it',
        'for i in 1 2; do until continue 2; do a; done; b; done; git push',
        [
          '0:bash /start inherited continue 2',
          '0:bash /start inherited continue 2',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a while whose test breaks the loop around it',
        'for i in 1 2; do while break 2; do a; done; b; done; git push',
        ['0:bash /start inherited break 2', '0:bash /start inherited git push'],
        {},
      ],
      [
        'an until whose test calls a function that continues, which bash ignores there',
        'g() { continue; }; until g; do a; break; done; git push',
        [
          '0:bash /start inherited g',
          '0:bash /start inherited continue',
          '0:bash /start inherited a',
          '0:bash /start inherited break',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a while whose body continues',
        'x=a; while [ $x = a ]; do x=git; continue; b; done; git push',
        [
          '0:bash /start inherited [ $x = a ]',
          '0:bash /start inherited continue',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an until whose body breaks',
        'until false; do break; done; git push',
        [
          '0:bash /start inherited false',
          '0:bash /start inherited break',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a return outside a function, which bash ignores',
        'return; git push',
        ['0:bash /start inherited return', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a break outside a loop, which bash ignores',
        'break; git push',
        ['0:bash /start inherited break', '0:bash /start inherited git push'],
        {},
      ],
      [
        'an exit in a subshell, which ends only the subshell',
        '(exit); git push',
        ['0:bash /start inherited exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'an exit in a command substitution, which ends only its subshell',
        'x=$(exit); git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'an exit sent to the background, which ends only its subshell',
        'exit & git push',
        ['0:bash /start inherited exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'an exit of a word that is not a number, which bash runs on after',
        'exit abc; git push',
        [
          '0:bash /start inherited exit abc',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a second EXIT trap, which replaces the first',
        "trap 'git push' EXIT; trap ls EXIT",
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited trap ls EXIT',
          '0:bash /start inherited ls',
        ],
        {},
      ],
      [
        'an EXIT trap set in a branch, which may replace the one before',
        `trap 'git push' EXIT; if test -n "$A"; then trap ls EXIT; fi`,
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited trap ls EXIT',
          '0:bash /start inherited ls',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        "an EXIT trap that trap '' EXIT clears",
        "trap 'git push' EXIT; trap '' EXIT; ls",
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited trap  EXIT',
          '0:bash /start inherited ls',
        ],
        {},
      ],
      [
        'an exit in a branch, whose EXIT trap runs in the folder of either path',
        `trap 'git push' EXIT; if test -n "$A"; then cd /usr; exit; fi; cd /var`,
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited cd /usr',
          '0:bash null inherited exit',
          '0:bash /start inherited cd /var',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a case item that ;& ends, whose next body runs from both',
        'x=git; case "$A" in a) x=ls;& b) $x push;; esac',
        ['unknown $x push'],
        {},
      ],
      [
        'a case item that ;;& ends, whose paths try the patterns after it',
        'x=git; case "$A" in a) x=ls;;& *) $x push;; esac',
        ['unknown $x push'],
        {},
      ],
      [
        'a case item after *, which no path reaches',
        'case "$A" in *) ls;; a) git push;; esac',
        ['0:bash /start inherited ls'],
        {},
      ],
      [
        'an && list, whose last part runs only after the parts before it',
        'test -n "$A" && cd /usr && git push',
        [
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited cd /usr',
          '0:bash /usr inherited git push',
        ],
        {},
      ],
      [
        'a negated test before ||',
        'x=git; ! test -n "$A" || x=ls; $x push',
        ['0:bash /start inherited test -n $A', 'unknown $x push'],
        {},
      ],
      [
        'a function named exit, which runs in place of the builtin',
        'exit() { a; }; exit; git push',
        [
          '0:bash /start inherited exit',
          '0:bash /start inherited a',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an exit that enable -n turned off, which bash does not find',
        'enable -n exit; exit; git push',
        [
          '0:bash /start inherited enable -n exit',
          '0:bash /start inherited exit',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an exit of a number past intmax_t, which bash runs on after',
        'exit 99999999999999999999; git push',
        [
          '0:bash /start inherited exit 99999999999999999999',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a trap - SIGEXIT, which bash refuses, keeping the EXIT trap',
        'trap "git push" EXIT; trap - SIGEXIT; b',
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited trap - SIGEXIT',
          '0:bash /start inherited b',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a call of a function two branches declare to write two variables',
        'x=git; if a; then f() { x=rm; }; else f() { y=1; }; fi; f; $x push',
        [
          '0:bash /start inherited a',
          '0:bash /start inherited f',
          'unknown $x push',
        ],
        {},
      ],
      [
        'a write to a variable that declare -i made an integer on one path',
        'if no; then declare -i n; fi; n=" 5"; cd "d$n"; git push',
        [
          '0:bash /start inherited no',
          '0:bash /start inherited cd d$n',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a cd that may fail before ||',
        'cd nowhere || git push',
        [
          '0:bash /start inherited cd nowhere',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a cd that may fail before || where a cd moved before it',
        'cd /a && cd nowhere || git push',
        [
          '0:bash /start inherited cd /a',
          '0:bash /a inherited cd nowhere',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a pushd that may fail before ||',
        'pushd /nowhere || git push',
        [
          '0:bash /start inherited pushd /nowhere',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      // bash 5.3.9 runs git push in each line whose redirection to nodir/f fails.
      [
        'a brace group that exits, after a ! and with a redirection that may fail, before ||',
        '! { exit; } > nodir/f || git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'an if whose test exits, after a ! and with a redirection that may fail, before ||',
        '! if exit; then :; fi > nodir/f || git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a while whose test exits, after a ! and with a redirection that may fail, before ||',
        '! while exit; do :; done > nodir/f || git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a for that exits, after a ! and with a redirection that may fail, before ||',
        '! for i in 1; do exit; done > nodir/f || git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a brace group that returns, after a ! and with a redirection that may fail, before ||',
        'f() { ! { return; } > nodir/f || git push; }; f',
        [
          '0:bash /start inherited f',
          '0:bash /start redirected return',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a brace group that breaks, after a ! and with a redirection that may fail, before ||',
        'for i in 1; do ! { break; } > nodir/f || git push; done',
        ['0:bash /start redirected break', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a brace group that continues, after a ! and with a redirection that may fail, before ||',
        'for i in 1; do ! { continue; } > nodir/f || git push; done',
        [
          '0:bash /start redirected continue',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a subshell that exits, after a ! and with a redirection that may fail, before ||',
        '! ( exit ) > nodir/f || git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a brace group that exits, with a redirection that may fail, before ||',
        '{ exit; } > nodir/f || git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a brace group that exits, after a ! and with a redirection that may fail',
        '! { exit; } > nodir/f; git push',
        ['0:bash /start redirected exit', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a call of a function that exits, after a ! and with a redirection that may fail, before &&',
        'g() { exit; }; ! g > nodir/f && git push',
        [
          '0:bash /start redirected g',
          '0:bash /start redirected exit',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a cd that may fail after a !',
        '! cd /nowhere && git push',
        [
          '0:bash /start inherited cd /nowhere',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function that runs cd and may fail before ||',
        'f() { cd /a || exit; }; f || git push',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited cd /a',
          '0:bash /start inherited exit',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a cd that may fail as the test of an if',
        'if cd nowhere; then a; else git push; fi',
        [
          '0:bash /start inherited cd nowhere',
          '0:bash /start/nowhere inherited a',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a cd that may fail as the test of an until',
        'until cd nowhere; do git push; break; done',
        [
          '0:bash /start inherited cd nowhere',
          '0:bash /start inherited git push',
          '0:bash /start inherited break',
        ],
        {},
      ],
      // Errexit is ignored in each command of these, so the pwd after a cd that fails runs
      // where the cd started: bash 5.3.9 prints /start for it (/nope is no folder).
      [
        'set -e and a block before || that runs cd',
        'set -e; { cd /nope; pwd; } || :',
        [
          '0:bash /start inherited set -e',
          '0:bash /start inherited cd /nope',
          '0:bash null inherited pwd',
          '0:bash null inherited :',
        ],
        {},
      ],
      [
        'set -e and a block as the test of an if that runs cd',
        'set -e; if { cd /nope; pwd; }; then :; fi',
        [
          '0:bash /start inherited set -e',
          '0:bash /start inherited cd /nope',
          '0:bash null inherited pwd',
          '0:bash null inherited :',
        ],
        {},
      ],
      [
        'set -e and a function before || that runs cd',
        'set -e; f() { cd /nope; pwd; }; f || :',
        [
          '0:bash /start inherited set -e',
          '0:bash /start inherited f',
          '0:bash /start inherited cd /nope',
          '0:bash null inherited pwd',
          '0:bash null inherited :',
        ],
        {},
      ],
      [
        'set -e and an eval before || that runs cd',
        "set -e; eval 'cd /nope; pwd' || :",
        [
          '0:bash /start inherited set -e',
          '0:bash /start inherited eval cd /nope; pwd',
          '0:bash /start inherited cd /nope',
          '0:bash null inherited pwd',
          '0:bash null inherited :',
        ],
        {},
      ],
      [
        'a function whose (( )) reads a value that holds an assignment the line writes later',
        "f(){ (( y )); }; x=ls; y='x=5'; f; $x push",
        ['0:bash /start inherited f', 'unknown $x push'],
        {},
      ],
      [
        'a function whose let reads a value that holds an assignment the line writes later',
        "f(){ let y; }; x=ls; y='x=5'; f; $x push",
        ['0:bash /start inherited f', 'unknown $x push'],
        {},
      ],
      [
        'a function named cd, which runs in place of the builtin',
        'cd() { :; }; cd sub; git push',
        [
          '0:bash /start inherited cd sub',
          '0:bash /start inherited :',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function named unset, which runs in place of the builtin',
        'unset() { :; }; x=git; unset x; $x push',
        [
          '0:bash /start inherited unset x',
          '0:bash /start inherited :',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function named read, which runs in place of the builtin',
        'read() { :; }; x=git; read x <<< ls; $x push',
        [
          '0:bash /start inherited read x',
          '0:bash /start inherited :',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function named eval, which runs in place of the builtin',
        "eval() { :; }; eval 'git push'; a",
        [
          '0:bash /start inherited eval git push',
          '0:bash /start inherited :',
          '0:bash /start inherited a',
        ],
        {},
      ],
      // #8791: bash 5.3.9 in POSIX mode finds a special builtin before a function (Bash
      // Reference Manual, 6.11 Bash and POSIX, 18), and any other builtin after it. The walk
      // reads both the special builtin and the function there (ADR 0009).
      [
        'a function named eval in POSIX mode, where the special builtin runs',
        "eval() { :; }; set -o posix; eval 'cd /tmp'; git status",
        [
          '0:bash /start inherited set -o posix',
          '0:bash /start inherited eval cd /tmp',
          '0:bash /start inherited :',
          '0:bash /start inherited cd /tmp',
          '0:bash null inherited git status',
        ],
        {},
      ],
      [
        'a function named eval in POSIX mode, where the special builtin writes a variable',
        "eval() { :; }; x=ls; set -o posix; eval 'x=git'; $x push",
        [
          '0:bash /start inherited set -o posix',
          '0:bash /start inherited eval x=git',
          '0:bash /start inherited :',
          'unknown $x push',
        ],
        {},
      ],
      [
        'a function named eval where a branch may have turned POSIX mode on',
        "eval() { :; }; x=ls; if a; then set -o posix; fi; eval 'x=git'; $x push",
        [
          '0:bash /start inherited a',
          '0:bash /start inherited set -o posix',
          '0:bash /start inherited eval x=git',
          '0:bash /start inherited :',
          'unknown $x push',
        ],
        {},
      ],
      [
        'a function named eval after POSIX mode is off again',
        "eval() { :; }; set -o posix; set +o posix; eval 'cd /tmp' && git status",
        [
          '0:bash /start inherited set -o posix',
          '0:bash /start inherited set +o posix',
          '0:bash /start inherited eval cd /tmp',
          '0:bash /start inherited :',
          '0:bash /start inherited git status',
        ],
        {},
      ],
      [
        'a function named eval in POSIX mode after enable -n eval, which may turn the builtin off',
        "eval() { :; }; x=ls; enable -n eval; set -o posix; eval 'x=git'; $x push",
        [
          '0:bash /start inherited enable -n eval',
          '0:bash /start inherited set -o posix',
          '0:bash /start inherited eval x=git',
          '0:bash /start inherited :',
          'unknown $x push',
        ],
        {},
      ],
      // bash 5.3.9 runs a, then git push.
      [
        'a function named trap in POSIX mode, where the special builtin runs',
        "trap() { :; }; set -o posix; trap 'git push' EXIT; a",
        [
          '0:bash /start inherited set -o posix',
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited :',
          '0:bash /start inherited a',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function named cd in POSIX mode, which is no special builtin',
        'cd() { :; }; set -o posix; cd /tmp && git status',
        [
          '0:bash /start inherited set -o posix',
          '0:bash /start inherited cd /tmp',
          '0:bash /start inherited :',
          '0:bash /start inherited git status',
        ],
        {},
      ],
      [
        'a function named trap, which runs in place of the builtin',
        "trap() { :; }; trap 'git push' EXIT; a",
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited :',
          '0:bash /start inherited a',
        ],
        {},
      ],
      [
        'builtin cd, which runs the builtin past a function of its name',
        'cd() { a; }; builtin cd sub; git push',
        ['0:bash /start inherited cd sub', '0:bash null inherited git push'],
        {},
      ],
      [
        'a function named exit that export -f gives a nested bash',
        'exit() { a; }; export -f exit; bash -c "exit; git push"',
        [
          '0:bash /start inherited bash -c exit; git push',
          '1:bash /start inherited exit',
          '1:bash null inherited git push',
        ],
        {},
      ],
      [
        'a function named exit that declare -fx gives sh, which finds the special builtin first',
        'exit() { a; }; declare -fx exit; sh -c "exit; git push"',
        [
          '0:bash /start inherited sh -c exit; git push',
          '1:posix /start inherited exit',
        ],
        {},
      ],
      [
        'an exported function that unset -f removes before a nested bash',
        'exit() { a; }; export -f exit; unset -f exit; bash -c "exit; git push"',
        [
          '0:bash /start inherited unset -f exit',
          '0:bash /start inherited bash -c exit; git push',
          '1:bash /start inherited exit',
        ],
        {},
      ],
      [
        'a function named exit that unset -f removes',
        'exit() { a; }; unset -f exit; exit; git push',
        [
          '0:bash /start inherited unset -f exit',
          '0:bash /start inherited exit',
        ],
        {},
      ],
      [
        'an unset of a name that is a variable and a function, which removes the variable',
        'exit=1; exit() { a; }; unset exit; exit; git push',
        [
          '0:bash /start inherited unset exit',
          '0:bash /start inherited exit',
          '0:bash /start inherited a',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function that sets an EXIT trap after trap - EXIT',
        'f() { trap "git push" EXIT; }; trap - EXIT; f',
        [
          '0:bash /start inherited trap - EXIT',
          '0:bash /start inherited f',
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function whose EXIT trap replaces one set before the call',
        'f() { trap "git push" EXIT; }; trap a EXIT; f; b',
        [
          '0:bash /start inherited trap a EXIT',
          '0:bash /start inherited f',
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited b',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an until whose last statement writes the value its condition runs',
        'x=no; until $x; do x=git; done',
        ['unknown $x'],
        {},
      ],
      [
        'a C-style for whose second pass runs a value the first pass wrote',
        'x=ls; for ((i=0; i<2; i++)); do $x push; x=git; done',
        ['unknown $x push'],
        {},
      ],
      [
        'a for whose pass runs eval, which writes a value the next pass runs',
        "x=ls; for f in $(a); do $x push; eval 'x=git'; done",
        [
          '0:bash /start redirected a',
          'unknown $x push',
          '0:bash null inherited eval x=git',
        ],
        {},
      ],
      [
        'a local in a function, which the return gives back',
        'x=git; f(){ local x=ls; }; f; $x push',
        ['0:bash /start inherited f', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a local with no value, which bash leaves unset in the function',
        'x=ls; f(){ local x; $x push; }; f',
        ['0:bash /start inherited f', 'unknown $x push'],
        {},
      ],
      [
        'a declare in a function, which makes a local',
        'x=ls; f(){ declare x=a; }; f; $x push',
        ['0:bash /start inherited f', '0:bash /start inherited ls push'],
        {},
      ],
      [
        'a local of an integer, which has no integer attribute in the call',
        'declare -i n; f(){ local n=" 5"; cd "d$n"; git push; }; f',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited cd d 5',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a local that hid an integer, which has it again after the return',
        'declare -i n; f(){ local n=" 5"; }; f; n=" 5"; cd "d$n"; git push',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited cd d5',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a function whose alias bash expanded as it read the body, redefined before the call',
        'shopt -s expand_aliases\nalias g=git\nf(){ g push; }\nalias g=ls\nf',
        [
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited alias g=ls',
          '0:bash /start inherited f',
          '0:bash /start inherited g push',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function that reads the stdin a pipe gives its call',
        'f(){ bash; }; echo "git push" | f',
        [
          '0:bash /start redirected echo git push',
          '0:bash /start inherited f',
          '0:bash /start inherited bash',
          '1:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function that an if declares on one path',
        'if a; then f(){ git push; }; fi; f',
        [
          '0:bash /start inherited a',
          '0:bash /start inherited f',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'command, which runs no function',
        'f(){ git push; }; command f',
        ['0:bash /start inherited f'],
        {},
      ],
      [
        'a function that a variable names',
        'x=f; f(){ git push; }; $x',
        ['0:bash /start inherited f', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a function that export -f gives zsh, which does not read it',
        'f(){ a; }; export -f f; zsh -c f; ls',
        [
          '0:bash /start inherited zsh -c f',
          '1:zsh null inherited f',
          '0:bash /start inherited ls',
        ],
        {},
      ],
      [
        'a while whose third pass runs a value two passes wrote, one after the other',
        'x=ls; y=ls; n=0; while test $n != 3; do $x push; x=$y; y=git; n=$((n+1)); done',
        ['0:bash null inherited test $n != 3', 'unknown $x push'],
        {},
      ],
      [
        'a C-style for whose post writes a value the next pass runs',
        'x=ls; for ((; ; x=git)); do $x push; test "$x" = ls || break; done',
        [
          'unknown $x push',
          '0:bash null inherited test $x = ls',
          '0:bash null inherited break',
        ],
        {},
      ],
      [
        'an unset of a name that is a variable and a function named cd, which keeps the function',
        'cd=1; cd() { :; }; unset cd; cd sub; git push',
        [
          '0:bash /start inherited unset cd',
          '0:bash /start inherited cd sub',
          '0:bash /start inherited :',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function that export -f gives zsh, which runs the builtin of its name',
        'f(){ a; }; export -f f; zsh -c "f; cd sub; git push"',
        [
          '0:bash /start inherited zsh -c f; cd sub; git push',
          '1:zsh null inherited f',
          '1:zsh null inherited cd sub',
          '1:zsh null inherited git push',
        ],
        {},
      ],
      [
        'a function that calls another, which reads the local of its caller',
        'x=a; f(){ local x=b; g; }; g(){ $x; }; f; $x',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited g',
          '0:bash /start inherited b',
          '0:bash /start inherited a',
        ],
        {},
      ],
      [
        'a function named sudo, which bash runs in place of the wrapper',
        'sudo(){ git push; }; sudo ls',
        ['0:bash /start inherited sudo ls', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a function named command, which bash runs in place of the precommand',
        'command(){ git push; }; command ls',
        [
          '0:bash /start inherited command ls',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function named builtin, which runs in place of the builtin cd it names',
        'builtin(){ cd /tmp; }; builtin cd /usr; git push',
        [
          '0:bash /start inherited builtin cd /usr',
          '0:bash /start inherited cd /tmp',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a function named timeout, which bash runs in place of the program',
        'timeout(){ git push; }; timeout 5 ls',
        [
          '0:bash /start inherited timeout 5 ls',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function named npx, which bash runs in place of the package runner',
        'npx(){ git push; }; npx foo',
        ['0:bash /start inherited npx foo', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a function named env, which bash runs in place of the program',
        'env(){ git push; }; env ls',
        ['0:bash /start inherited env ls', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a call with an assignment in front of it, which the body reads',
        'f(){ $x push; }; x=ls; x=git f',
        ['0:bash /start inherited f', '0:bash /start inherited git push'],
        {},
      ],
      [
        "a call with an assignment in front of it, which gives the caller's value back",
        'f(){ :; }; x=ls; x=git f; $x push',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited :',
          '0:bash /start inherited ls push',
        ],
        {},
      ],
      [
        'a call with an assignment in front of it, which a shell it starts gets',
        "f(){ bash -c '$x push'; }; x=git f",
        [
          '0:bash /start inherited f',
          '0:bash /start inherited bash -c $x push',
          '1:bash /start inherited git push',
        ],
        {},
      ],
      [
        'an unset of a name that may be a variable, which may remove the function cd',
        'cd(){ :; }; if a; then cd=1; fi; unset cd; cd /tmp; git push',
        [
          '0:bash /start inherited a',
          '0:bash /start inherited unset cd',
          '0:bash /start inherited cd /tmp',
          '0:bash /start inherited :',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'set -o allexport, which exports a value written after it',
        "set -o allexport; x=git; bash -c '$x push'",
        [
          '0:bash /start inherited set -o allexport',
          '0:bash /start inherited bash -c $x push',
          '1:bash /start inherited git push',
        ],
        {},
      ],
      [
        'local outside a function, which bash refuses',
        'x=ls; local x=git; $x push',
        ['0:bash /start inherited ls push'],
        {},
      ],
      [
        'declare of a word that names the variable once expanded',
        'x=ls; n=x; declare "$n=git"; $x push',
        ['0:bash /start inherited git push'],
        {},
      ],
      [
        'declare of a word the walk does not know, which may write any variable',
        'x=ls; declare "$n=git"; $x push',
        ['unknown $x push'],
        {},
      ],
      [
        'a program word the walk does not know, which may be cd',
        'x=$(a); $x; git push',
        [
          '0:bash /start redirected a',
          'unknown $x',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a function named export, which bash runs in place of the clause',
        'function export { git push; }; export x=1',
        [
          '0:bash /start inherited export x=1',
          '0:bash /start inherited git push',
        ],
        {},
      ],
      [
        'a function named let, which bash runs in place of the clause',
        'function let { git push; }; let x=1',
        ['0:bash /start inherited let x=1', '0:bash /start inherited git push'],
        {},
      ],
      [
        'an unalias on the line before a call',
        'shopt -s expand_aliases\nalias g=git\nunalias g\ng push',
        [
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited unalias g',
          '0:bash /start inherited g push',
        ],
        {},
      ],
      [
        'an unalias -a on the line before a call',
        'shopt -s expand_aliases\nalias g=git\nunalias -a\ng push',
        [
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited unalias -a',
          '0:bash /start inherited g push',
        ],
        {},
      ],
      [
        'an unalias on the line of the call, which bash read with the alias',
        'shopt -s expand_aliases\nalias g=git\nunalias g; g push',
        [
          '0:bash /start inherited shopt -s expand_aliases',
          '0:bash /start inherited alias g=git',
          '0:bash /start inherited unalias g',
          '0:bash /start inherited g push',
          '0:bash /start inherited git push',
        ],
        {},
      ],
    ] as const,
    ([shape, text, expected, options]) =>
      test(
        `the commands after ${shape} are the ones bash may run`,
        options,
        async () => {
          // Act
          const seen = (
            await Array.fromAsync(
              new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
            )
          )
            .filter(
              (item) =>
                item.kind === 'program' || item.kind === 'unknown-program',
            )
            .map((item) =>
              item.kind === 'unknown-program'
                ? `unknown ${[item.program, ...item.args].map(wordText).join(' ')}`
                : `${item.depth}:${item.script.variant} ${item.place.kind === 'local' ? String(item.place.cwd) : item.place.via} ${item.stdout} ${[item.program, ...item.args].map(wordText).join(' ')}`,
            );

          // Assert
          assert.deepEqual(seen, expected);
        },
      ),
  );

  void test.each(
    [
      [
        'a value the line writes after the function',
        'x=ls; f(){ $x push; }; x=git; f',
        ['0:bash /start inherited git push'],
      ],
      [
        'the value at each of two calls',
        'x=ls; f(){ $x push; }; x=git; f; x=cat; f',
        [
          '0:bash /start inherited git push',
          '0:bash /start inherited cat push',
        ],
      ],
      [
        'the folder of the call',
        'f(){ git push; }; cd /usr && f',
        ['0:bash /usr inherited git push'],
      ],
      [
        'a value it writes, after the call',
        'f(){ x=git; }; x=ls; f; $x push',
        ['0:bash /start inherited git push'],
      ],
      [
        'a folder it moves to, after the call',
        'f(){ cd /usr; }; f; git push',
        ['0:bash null inherited git push'],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`a function call runs its commands with ${shape}`, async () => {
        // Act
        const seen = (await commands(text)).filter((line) =>
          line.endsWith(' push'),
        );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  // #8909. zsh calls a function with no name where it is declared; each comment gives
  // what zsh 5.9.1 -f printed in /start, with rm and git as programs that print their
  // words.
  void test.each(
    [
      // zsh: rm -rf /x
      ['() { …; }', '() { rm -rf /x; }', ['0:zsh /start inherited rm -rf /x']],
      // zsh: rm -rf /x
      [
        '() { …; } with arguments',
        '() { rm -rf /x; } a b',
        ['0:zsh /start inherited rm -rf /x'],
      ],
      // zsh: rm -rf /x
      [
        'function { …; }',
        'function { rm -rf /x; }',
        ['0:zsh /start inherited rm -rf /x'],
      ],
      // zsh: rm -rf /x
      [
        'function { …; } with an argument',
        'function { rm -rf /x; } a',
        ['0:zsh /start inherited rm -rf /x'],
      ],
      // zsh: /tmp
      [
        'a cd in it, after it',
        '() { cd /tmp || exit; }; pwd',
        [
          '0:zsh /start inherited cd /tmp',
          '0:zsh /start inherited exit',
          '0:zsh /tmp inherited pwd',
        ],
      ],
      // zsh: git push
      [
        'a variable it writes, after it',
        '() { y=git; }; $y push',
        ['0:zsh /start inherited git push'],
      ],
      // zsh: rm-ran on stderr, then "args: w", for `() { echo "args: $@"; } $(echo rm-ran >&2; echo w)`
      [
        'a substitution in its arguments',
        '() { echo $1; } $(rm -rf /x)',
        ['0:zsh /start redirected rm -rf /x', '0:zsh /start inherited echo $1'],
      ],
      // zsh: rm -rf /x
      [
        'a return 1 in it, before ||',
        '() { return 1; } || rm -rf /x',
        ['0:zsh /start inherited return 1', '0:zsh /start inherited rm -rf /x'],
      ],
      // zsh: nothing, with status 3
      [
        'an exit in it',
        '() { exit 3; }; rm -rf /x',
        ['0:zsh /start inherited exit 3'],
      ],
      // zsh: rm -rf /x
      [
        'one in a function',
        'f() { () { rm -rf /x; }; }; f',
        ['0:zsh /start inherited f', '0:zsh /start inherited rm -rf /x'],
      ],
      // zsh: rm -rf /x
      [
        'one in another',
        '() { () { rm -rf /x; }; }',
        ['0:zsh /start inherited rm -rf /x'],
      ],
      // zsh: rm -rf /x; eight of them hold no call of a function one in another
      [
        'eight, one in another, around a call',
        'f() { rm -rf /x; }; () { () { () { () { () { () { () { () { f; }; }; }; }; }; }; }; }',
        ['0:zsh /start inherited f', '0:zsh /start inherited rm -rf /x'],
      ],
      // zsh: . (ls -d .); a function with a name runs only at its call
      [
        'a function with a name',
        'f() { rm -rf /x; }; ls',
        ['0:zsh /start inherited ls'],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`the commands of ${shape} are the ones zsh runs`, async () => {
        // Act
        const seen = await commands(text, START, 'zsh');

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  void test.each(
    [
      [
        'an export in an if with no else over an earlier export',
        'export GIT_INDEX_FILE=/tmp/a; if test -n "$A"; then export GIT_INDEX_FILE=/tmp/b; fi; git commit',
        UNKNOWN,
      ],
      [
        'an if and an else that export the same value',
        'if test -n "$A"; then export GIT_INDEX_FILE=/tmp/a; else export GIT_INDEX_FILE=/tmp/a; fi; git commit',
        setTo('/tmp/a'),
      ],
    ] as const,
    ([shape, text, value]) =>
      test(`the environment after ${shape} holds what bash may export`, async () => {
        // Act
        const [, command] = await programs(text);

        // Assert
        assert.equal(command?.place.kind, 'local');
        assert.deepEqual(
          [
            command.name,
            command.place.environment.variables.get('GIT_INDEX_FILE'),
          ],
          ['git', value],
        );
      }),
  );

  void test.each(
    [
      [
        'sh, which gives the value in front of a call back after it',
        'f(){ :; }; x=ls; x=git f; $x push',
        'posix',
        [
          '0:posix /start inherited f',
          '0:posix /start inherited :',
          '0:posix /start inherited ls push',
        ],
      ],
    ] as const,
    ([shape, text, variant, expected]) =>
      test(`the commands of ${shape} are the ones it runs`, async () => {
        // Act
        const seen = await commands(text, START, variant);

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  void test.each(
    [
      [
        'set -a, which exports a function declared after it',
        'set -a; f(){ git push; }; bash -c f',
        [
          '0:bash /start set -a',
          '0:bash /start bash -c f',
          '1:bash /start f',
          'unwalked unknown-text by f',
        ],
      ],
      [
        'set +a after set -a, which exports no function declared after it',
        'set -a; set +a; f(){ git push; }; bash -c f',
        [
          '0:bash /start set -a',
          '0:bash /start set +a',
          '0:bash /start bash -c f',
          '1:bash /start f',
        ],
      ],
      [
        'an alias defined by a word the walk does not know, which may be any alias',
        'shopt -s expand_aliases\nalias "g=$x"\ng push',
        [
          '0:bash /start shopt -s expand_aliases',
          '0:bash /start alias g=$x',
          '0:bash /start g push',
          'unwalked unknown-text by g',
        ],
      ],
      [
        'an alias that one branch defines by a word the walk does not know',
        'shopt -s expand_aliases\nif a; then alias "g=$x"; fi\ng push',
        [
          '0:bash /start shopt -s expand_aliases',
          '0:bash /start a',
          '0:bash /start alias g=$x',
          '0:bash /start g push',
          'unwalked unknown-text by g',
        ],
      ],
      [
        'an eval of a text the walk does not know, after which export may call a function it declared',
        'eval "$x"; export y=1; git push',
        [
          '0:bash /start eval $x',
          'unwalked unknown-text by eval',
          '0:bash null git push',
        ],
      ],
      [
        'a local of a name the walk does not know, which may hide the variable the function writes',
        'f(){ local "$n"; x=git; }; x=ls; f; $x push',
        ['0:bash /start f', 'unknown $x push'],
      ],
      [
        'a local of a name the walk does not know, before a local of the variable the function writes',
        'f(){ local "$n"; x=git; local x; }; x=ls; f; $x push',
        ['0:bash /start f', 'unknown $x push'],
      ],
      [
        'a word after command that the walk does not know, which may be an option or cd',
        'command "$x" /tmp; git push',
        [
          '0:bash /start command $x /tmp',
          'unwalked unknown-option by command',
          '0:bash null git push',
        ],
      ],
      [
        'an eval of a text the walk does not know, which may cd',
        'eval "$x"; git push',
        [
          '0:bash /start eval $x',
          'unwalked unknown-text by eval',
          '0:bash null git push',
        ],
      ],
      [
        'an eval of a text the walk does not know, which may declare the function a later command calls',
        'eval "$x"; y=git; a; $y push',
        [
          '0:bash /start eval $x',
          'unwalked unknown-text by eval',
          '0:bash null a',
          'unknown $y push',
        ],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`the items after ${shape} are the ones bash may run`, async () => {
        // Act
        const seen = (
          await Array.fromAsync(
            new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START),
          )
        )
          .filter((item) => item.kind !== 'script')
          .map((item) =>
            item.kind === 'unwalked'
              ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
              : item.kind === 'unknown-program'
                ? `unknown ${[item.program, ...item.args].map(wordText).join(' ')}`
                : `${item.depth}:${item.script.variant} ${item.place.kind === 'local' ? String(item.place.cwd) : item.place.via} ${[item.program, ...item.args].map(wordText).join(' ')}`,
          );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('loops in loops, each of which writes a chain of values, are walked in a time that grows with their number', async () => {
    // Arrange
    let body = '';
    for (let level = 5; level >= 1; level -= 1) {
      const name = (i: number) => `v${level}_${i}`;
      const reset = Array.from({ length: 15 }, (_, i) => `${name(i)}=ls`);
      const step = Array.from(
        { length: 14 },
        (_, i) => `${name(i)}=$${name(i + 1)}`,
      );
      body = `${reset.join('; ')}; while :; do ${body}${step.join('; ')}; ${name(14)}=git; done; `;
    }
    const deadline = performance.now() + 10_000;

    // Act
    const seen = (
      await Array.fromAsync(
        new ShellParser(SH_SYNTAX).parse(`${body}git push`, 'bash').walk(START),
      )
    )
      .filter((item) => item.kind === 'program')
      .map((item) => {
        assert.ok(performance.now() < deadline, 'the walk took 10 s');
        return wordText(item.program);
      });

    // Assert
    assert.deepEqual(seen, [':', ':', ':', ':', ':', 'git']);
  });

  test('a function that calls itself is read to a depth of 8 calls, and past it is an unwalked script', async () => {
    // Act
    const seen = (
      await Array.fromAsync(
        new ShellParser(SH_SYNTAX)
          .parse('f(){ git push; f; }; f', 'bash')
          .walk(START),
      )
    )
      .filter((item) => item.kind !== 'script')
      .map((item) =>
        item.kind === 'unwalked'
          ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
          : wordText(item.program),
      );

    // Assert
    assert.deepEqual(seen, [
      ...Array.from({ length: 8 }, () => ['f', 'git']).flat(),
      'f',
      'unwalked depth by f',
    ]);
  });

  test('a return in a function ends its body', async () => {
    // Act
    const seen = (await commands('f(){ return; git push; }; f; ls')).filter(
      (line) => line.endsWith(' push'),
    );

    // Assert
    assert.deepEqual(seen, []);
  });

  test('an alias that two branches define with two texts is read again as a text the walk does not know', async () => {
    // Act
    const seen = (
      await Array.fromAsync(
        new ShellParser(SH_SYNTAX)
          .parse(
            'if test -n "$A"; then alias g=ls; else alias g=git; fi\ng push',
            'bash',
          )
          .walk(START),
      )
    )
      .filter((item) => item.kind !== 'script')
      .map((item) =>
        item.kind === 'unwalked'
          ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
          : `${item.kind} ${wordText(item.program)}`,
      );

    // Assert
    assert.deepEqual(seen, [
      'program test',
      'program alias',
      'program alias',
      'program g',
      'unwalked unknown-text by g',
    ]);
  });

  test('a word after a function the walk does not read, declared in two branches with two texts that define an alias, is the program it names, flagged', async () => {
    // Act
    const seen = (
      await Array.fromAsync(
        new ShellParser(SH_SYNTAX)
          .parse(
            'shopt -s expand_aliases\nif a; then f() { alias g=rm; }; else f() { alias g=git; }; fi; f\ng push',
            'bash',
          )
          .walk(START),
      )
    )
      .filter((item) => item.kind !== 'script')
      .map((item) =>
        item.kind === 'unwalked'
          ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
          : item.kind === 'program'
            ? `${[item.program, ...item.args].map(wordText).join(' ')} ${String(item.mayBeShadowed)}`
            : item.kind,
      );

    // Assert
    assert.deepEqual(seen, [
      'shopt -s expand_aliases false',
      'a false',
      'f true',
      'unwalked unknown-text by f',
      'g push true',
    ]);
  });

  test('an export in an if with no else leaves the variable maybe unset', async () => {
    // Act
    const [, command] = await programs(
      'if test -n "$A"; then export GIT_INDEX_FILE=/tmp/b; fi; git commit',
    );

    // Assert
    assert.equal(command?.place.kind, 'local');
    assert.deepEqual(
      [command.name, command.place.environment.variables.get('GIT_INDEX_FILE')],
      ['git', MAYBE_UNSET],
    );
  });

  // Rows: bash 5.3.9, zsh 5.9.1 -f, and dash 0.5.13 and bash as sh for sh, each ran `if
  // TEST; then echo A; else echo B; fi` (/tmp/pkg-survey-2026-12-16/impl-8958/pair2.out).
  // A test the walk cannot decide takes both branches, whatever the shell printed.
  void test.each(
    [
      ['-n of the empty string', 'bash', `[ -n '' ]`, ['B']],
      ['-n of a word', 'bash', '[ -n x ]', ['A']],
      ['-z of the empty string', 'bash', `[ -z '' ]`, ['A']],
      ['-n of a variable the line sets', 'bash', 'x=1; [ -n "$x" ]', ['A']],
      ['test =', 'bash', 'test a = a', ['A']],
      ['test !=', 'bash', 'test a != a', ['B']],
      [`bash's ==`, 'bash', '[ a == a ]', ['A']],
      ['-eq', 'bash', '[ 3 -eq 3 ]', ['A']],
      ['-lt', 'bash', '[ 3 -lt 2 ]', ['B']],
      ['-le of a negative integer', 'bash', '[ -5 -le 2 ]', ['A']],
      ['-ge', 'bash', '[ 4 -ge 4 ]', ['A']],
      ['-gt', 'bash', '[ 4 -gt 4 ]', ['B']],
      ['-ne', 'bash', '[ 4 -ne 4 ]', ['B']],
      ['! and a unary primary', 'bash', `[ ! -n '' ]`, ['A']],
      ['! and a binary primary', 'bash', '[ ! a = b ]', ['A']],
      ['parentheses around a word', 'bash', `[ '(' x ')' ]`, ['A']],
      ['parentheses around a unary primary', 'bash', `[ '(' -z x ')' ]`, ['B']],
      ['-a of three operands', 'bash', `[ a -a '' ]`, ['B']],
      ['-o of three operands', 'bash', `[ a -o '' ]`, ['A']],
      ['no operand', 'bash', '[ ]', ['B']],
      ['the empty string', 'bash', `[ '' ]`, ['B']],
      ['-n alone, a non-empty string', 'bash', '[ -n ]', ['A']],
      ['! alone, a non-empty string', 'bash', '[ ! ]', ['A']],
      ['test with no operand', 'bash', 'test', ['B']],
      ['command [', 'bash', 'command [ a = a ]', ['A']],
      ['[ negated by !', 'bash', '! [ a = a ]', ['B']],
      ['two tests with &&', 'bash', 'x=1; [ -n "$x" ] && [ "$x" = 1 ]', ['A']],
      ['[[ -n ]]', 'bash', '[[ -n x ]]', ['A']],
      ['[[ -z ]]', 'bash', '[[ -z x ]]', ['B']],
      ['[[ == ]] of a literal', 'bash', '[[ a == a ]]', ['A']],
      ['[[ = ]] of a quoted word', 'bash', `[[ a = 'a' ]]`, ['A']],
      ['[[ != ]]', 'bash', '[[ a != a ]]', ['B']],
      ['[[ -eq && -n ]]', 'bash', 'x=1; [[ $x -eq 1 && -n x ]]', ['A']],
      ['[[ || ]]', 'bash', `[[ '' || x ]]`, ['A']],
      ['[[ ! ( ) ]]', 'bash', '[[ ! ( a == a ) ]]', ['B']],
      [`zsh's [ -n ]`, 'zsh', `[ -n '' ]`, ['B']],
      [`zsh's [ = ]`, 'zsh', '[ a = a ]', ['A']],
      [`zsh's [ -eq ]`, 'zsh', '[ 3 -eq 3 ]', ['A']],
      [`zsh's [ -a ]`, 'zsh', `[ a -a '' ]`, ['B']],
      [`zsh's [ ! -z ]`, 'zsh', '[ ! -z x ]', ['A']],
      [`zsh's [[ == ]]`, 'zsh', '[[ a == a ]]', ['A']],
      [`zsh's [[ || ]]`, 'zsh', `[[ -n '' || 1 -lt 2 ]]`, ['A']],
      [`sh's [ -n ]`, 'posix', `[ -n '' ]`, ['B']],
      [`sh's [ = ]`, 'posix', '[ a = a ]', ['A']],
      [`sh's [ -gt ]`, 'posix', '[ 3 -gt 2 ]', ['A']],
      [`sh's [ -o ]`, 'posix', `[ a -o '' ]`, ['A']],
      [`sh's [ ( ) ]`, 'posix', `[ '(' a ')' ]`, ['A']],
      [`sh's [ ! ( ) ]`, 'posix', `[ ! '(' a ')' ]`, ['B']],
      ['a word the walk does not know', 'bash', '[ -n "$X" ]', ['A', 'B']],
      ['a file test', 'bash', '[ -e /nonexistent ]', ['A', 'B']],
      [
        'an integer comparison of a word that is no integer',
        'bash',
        '[ x -eq 1 ]',
        ['A', 'B'],
      ],
      ['an integer with a leading 0', 'bash', '[ 010 -eq 10 ]', ['A', 'B']],
      [
        'an integer past 64 bits',
        'bash',
        '[ 99999999999999999999 -eq 1 ]',
        ['A', 'B'],
      ],
      ['two words, which bash refuses', 'bash', '[ a b ]', ['A', 'B']],
      ['[ with no ]', 'bash', '[ a = a', ['A', 'B']],
      ['five operands', 'bash', '[ a = b -o c = c ]', ['A', 'B']],
      ['[[ == ]] of a pattern', 'bash', '[[ ab == a* ]]', ['A', 'B']],
      [
        '[[ -eq ]] of an integer with a leading 0',
        'bash',
        '[[ 010 -eq 8 ]]',
        ['A', 'B'],
      ],
      [`zsh's quoted ==`, 'zsh', `[ a '==' a ]`, ['A', 'B']],
      [
        `sh's ==, which dash refuses and bash as sh runs`,
        'posix',
        '[ a == a ]',
        ['A', 'B'],
      ],
      ['[[ && of a test that fails', 'bash', '[[ -z x && -n x ]]', ['B']],
      [
        '[[ && of a word the walk does not know and a test that fails',
        'bash',
        '[[ $X && -z x ]]',
        ['B'],
      ],
      [
        '[[ || of a word the walk does not know and a test that passes',
        'bash',
        '[[ $X || -n x ]]',
        ['A'],
      ],
      ['-lt of two equal integers', 'bash', '[ 2 -lt 2 ]', ['B']],
      ['[ with no ] after -n and a word', 'bash', '[ -n x', ['A', 'B']],
      [
        'a value the shell splits into more operands',
        'bash',
        `x='a b'; [ -n $x ]`,
        ['A', 'B'],
      ],
      ['a value that is a pattern', 'bash', `x='*'; [ $x = '*' ]`, ['A', 'B']],
      ['! and the empty string', 'bash', `[ ! '' ]`, ['A']],
      ['a file comparison', 'bash', '[ /a -nt /b ]', ['A', 'B']],
      ['[[ ]] of the empty string', 'bash', `[[ '' ]]`, ['B']],
      ['[[ ]] of a word', 'bash', '[[ x ]]', ['A']],
      [
        'a redirection that may fail',
        'bash',
        '[ -n x ] > /nonexistent/f',
        ['A', 'B'],
      ],
      ['a redirection to /dev/null', 'bash', '[ -n x ] 2>/dev/null', ['A']],
      [
        'a copy of an opened /dev/null',
        'bash',
        '[ -n x ] > /dev/null 2>&1',
        ['A'],
      ],
      ['a copy onto a file name', 'bash', '[ -n x ] 2>&/dev/null', ['A', 'B']],
      [
        '[[ ]] with a redirection that may fail',
        'bash',
        '[[ -n x ]] > /nonexistent/f',
        ['A', 'B'],
      ],
      // bash printed B: its ! does not turn over the failed redirection of a [[ ]].
      [
        'a ! before a [[ ]] that fails, with a redirection that may fail',
        'bash',
        '! [[ -n "" ]] > /nonexistent/f',
        ['A', 'B'],
      ],
      // bash printed A.
      [
        'a ! before a [ ] that fails, with a redirection that may fail',
        'bash',
        '! [ -n "" ] > /nonexistent/f',
        ['A'],
      ],
      [
        '[[ || of a test that passes and one that fails',
        'bash',
        '[[ x || -z x ]]',
        ['A'],
      ],
      // dash read each of the next four apart (B) and bash as sh as a binary -a or -o (A)
      // (/tmp/pkg-survey-2026-12-16/impl-8958b/cond.out).
      ['sh: -a after !', 'posix', '[ ! -a b ]', ['A', 'B']],
      ['sh: -o after !', 'posix', '[ ! -o b ]', ['A', 'B']],
      ['sh: -a after a unary primary', 'posix', '[ -z -a y ]', ['A', 'B']],
      ['sh: -a after (', 'posix', `[ '(' -a b ]`, ['A', 'B']],
      ['sh: -a between two words', 'posix', '[ x -a y ]', ['A']],
      ['sh: -o between two words', 'posix', `[ x -o '' ]`, ['A']],
      [`bash's -a after !`, 'bash', '[ ! -a b ]', ['A']],
      // zsh -f printed B for each of the next two with no terminal, A after emulate sh.
      [`zsh's lone -t`, 'zsh', '[ -t ]', ['A', 'B']],
      [`zsh's test -t`, 'zsh', 'test -t', ['A', 'B']],
      [`zsh's ! -t`, 'zsh', '[ ! -t ]', ['A', 'B']],
      [`bash's lone -t`, 'bash', '[ -t ]', ['A']],
      [`bash's integer past 32 bits`, 'bash', '[ 2147483648 -gt 1 ]', ['A']],
      // bash printed A, B, B and A.
      [
        '[[ == of a quoted right side under nocasematch',
        'bash',
        'shopt -s nocasematch; [[ A == "a" ]]',
        ['A', 'B'],
      ],
      [
        '[[ != of a quoted right side under nocasematch',
        'bash',
        'shopt -s nocasematch; [[ A != "a" ]]',
        ['A', 'B'],
      ],
      // zsh -f printed B: it has no nocasematch.
      [`zsh's [[ == of two cases`, 'zsh', '[[ A == "a" ]]', ['B']],
      [
        '[[ == of one text under nocasematch',
        'bash',
        'shopt -s nocasematch; [[ a == "a" ]]',
        ['A'],
      ],
      // bash printed A: `local -` gives back only the options of set.
      [
        '[[ == after a function turns nocasematch on behind local -',
        'bash',
        'f() { local -; shopt -s nocasematch; }; f; [[ A == "a" ]]',
        ['A', 'B'],
      ],
      [
        '[[ == after a shopt name the walk does not know',
        'bash',
        'shopt -s lastpipe $o; [[ A == "a" ]]',
        ['A', 'B'],
      ],
      // zsh -f printed B, B, A, A, A and B.
      [`[[ of zsh's =cmd`, 'zsh', '[[ =ls == "=ls" ]]', ['A', 'B']],
      [`[ of zsh's =cmd`, 'zsh', '[ =ls = "=ls" ]', ['A', 'B']],
      ['[ of a quoted =cmd', 'zsh', '[ "=ls" = "=ls" ]', ['A']],
      ['[ of a lone =', 'zsh', '[ x = = ]', ['B']],
    ] as const,
    ([shape, variant, condition, branches]) =>
      test(`if takes the branch of ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX)
            .parse(`if ${condition}; then echo A; else echo B; fi`, variant)
            .walk(START),
        );

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'program' && item.name === 'echo'
              ? item.args.map(wordText)
              : [],
          ),
          branches,
        );
      }),
  );

  test('a known test runs on to the next statement', async () => {
    // Act
    const items = await Array.fromAsync(
      new ShellParser(SH_SYNTAX)
        .parse('[ -n x ]; git status; [[ -z x ]]; git log', 'bash')
        .walk(START),
    );

    // Assert
    assert.deepEqual(
      items.flatMap((item) => (item.kind === 'program' ? [item.name] : [])),
      ['[', 'git', 'git'],
    );
  });

  test('a known test before && and || runs only the side its status takes', async () => {
    // Act
    const items = await Array.fromAsync(
      new ShellParser(SH_SYNTAX)
        .parse(`s=1; [ -n "$s" ] || git push; [ -z "$s" ] && git reset`, 'bash')
        .walk(START),
    );

    // Assert
    assert.deepEqual(
      items.flatMap((item) => (item.kind === 'program' ? [item.name] : [])),
      ['[', '['],
    );
  });
});

suite('files the host reads', () => {
  // The files of the rows, as /tmp/pkg-survey-2026-12-16/impl-8849-read/probe.sh writes
  // them for bash 5.3.9, dash 0.5.13 and zsh 5.9.1.
  const FILES = new Map([
    ['/start/a.sh', 'cd /tmp\nexport G=1\nf() { git push; }\n'],
    ['/start/r.sh', 'echo before\nreturn\ngit push\n'],
    ['/start/b.sh', '. /start/a.sh\n'],
    ['/start/args.sh', '"$1" push\n'],
    ['/start/sets.sh', 'set -- z\n'],
    ['/start/env.sh', 'git fetch\n'],
    ['/start/self.sh', '. /start/self.sh\n'],
    ['/etc/zshenv', ''],
    ['/home/me/.zshenv', 'git fetch\n'],
    ['/start/bare.sh', 'git fetch\n'],
    ['/start/sub/bare.sh', 'git pull\n'],
    ['/start/rc', 'echo rcfile\n'],
    ['/etc/profile', 'echo etc-profile\n'],
    ['/home/me/.bash_login', 'echo bash-login\n'],
    ['/home/me/.profile', 'echo dot-profile\n'],
    ['/home/me/.bashrc', 'echo bashrc\n'],
    ['/start/count.sh', 'n=$((n + 1))\n'],
  ]);

  // A file of a row: its text, or the code of the error Node's readFileSync throws for it
  // (null is ENOENT, no such file).
  type RowFile = string | null | { readonly code: string };

  // A reader of `files` that throws as readFileSync throws: an Error with Node's code.
  const reader =
    (files: (path: string) => RowFile | undefined) =>
    (path: string): string => {
      const file = files(path);
      if (typeof file === 'string') return file;
      throw Object.assign(new Error(`cannot read ${path}`), {
        code: file?.code ?? 'ENOENT',
      });
    };

  // Each walked item: a command as `commands` gives it, or an unwalked script.
  async function walked(
    text: string,
    variant: ShellVariant,
    files: Readonly<Record<string, RowFile>> = {},
  ): Promise<string[]> {
    return (
      await Array.fromAsync(
        new ShellParser(SH_SYNTAX).parse(text, variant).walk({
          ...START,
          read: reader((path) =>
            Object.hasOwn(files, path) ? files[path] : FILES.get(path),
          ),
        }),
      )
    ).flatMap((item) => {
      if (item.kind === 'unwalked') return [`unwalked ${item.reason}`];
      if (item.kind === 'script') return [];
      const place = item.place.kind === 'local' ? String(item.place.cwd) : '';
      const g =
        item.place.kind === 'local'
          ? item.place.environment.variables.get('G')
          : undefined;
      return [
        `${item.depth} ${place} ${[item.program, ...item.args].map(wordText).join(' ')}${g?.kind === 'set' ? ` G=${g.value}` : ''}`,
      ];
    });
  }

  // NixOS 26.05's /etc/profile and /etc/bashrc source each other, each guarded by a test
  // of a variable the other sets: the known test ends the recursion where bash ends it.
  test('a login shell reads two startup files that source each other once each', async () => {
    // Act
    const seen = await walked(`bash -lc 'git status'`, 'bash', {
      '/etc/profile': [
        'if [ -n "$__ETC_PROFILE_SOURCED" ]; then return; fi',
        '__ETC_PROFILE_SOURCED=1',
        'export __ETC_PROFILE_DONE=1',
        'if [ -n "${BASH_VERSION:-}" ]; then . /etc/bashrc; fi',
      ].join('\n'),
      '/etc/bashrc': [
        'if [ -n "$__ETC_BASHRC_SOURCED" ] || [ -n "$NOSYSBASHRC" ]; then return; fi',
        '__ETC_BASHRC_SOURCED=1',
        'if [ -z "$__ETC_PROFILE_DONE" ]; then . /etc/profile; fi',
      ].join('\n'),
    });

    // Assert
    assert.deepEqual(
      seen.filter(
        (item) => item.includes('/etc/') || item.startsWith('unwalked'),
      ),
      ['1 /start . /etc/bashrc'],
    );
  });

  // Code in a startup file that the walk cannot read is a layer in front of the script, not
  // the line's text (ADR 0014): no item, and the script's words come back flagged where it
  // may have defined a function or an alias. The line's own unread text stays an item.
  // Probed on bash 5.3.9 and zsh 5.9.1 (/tmp/pkg-survey-2026-12-16/impl-9033/real.out): a
  // BASH_ENV file's `eval` defined a git function that `bash -c 'git status'` ran, and a
  // .zshenv's `source` of a file zsh cannot read or name failed and the script ran.
  void test.each(
    [
      [
        "a login bash whose /etc/profile sources an /etc/bashrc that evals dircolors' output (NixOS)",
        `bash -lc 'git status'`,
        {
          '/etc/profile': '. /etc/bashrc\n',
          '/etc/bashrc': 'eval "$(dircolors -b)"\n',
        },
        [],
        true,
      ],
      [
        "a login bash with that /etc/profile, whose BASH_ENV the line's own value names",
        `BASH_ENV="$x" bash -lc 'git status'`,
        {
          '/etc/profile': '. /etc/bashrc\n',
          '/etc/bashrc': 'eval "$(dircolors -b)"\n',
        },
        ['unknown-text by bash'],
        true,
      ],
      [
        'the same eval in the line itself',
        `eval "$(dircolors -b)"; git status`,
        {},
        ['unknown-text by eval'],
        true,
      ],
      [
        'a nested zsh whose ~/.zshenv sources a file it cannot name',
        `zsh -c 'git status'`,
        { '/home/me/.zshenv': 'source "$PLUGIN_DIR/x.zsh"\n' },
        [],
        true,
      ],
      [
        'a nested bash whose BASH_ENV file runs a bash -c of text the walk cannot read, in a process of its own',
        `BASH_ENV=/env.sh bash -c 'git status'`,
        { '/env.sh': 'bash -c "$x"\n' },
        [],
        false,
      ],
      [
        'a login bash whose /etc/profile mvdan/sh cannot parse, which may name another HOME for ~/.profile',
        `bash -lc 'git status'`,
        { '/etc/profile': 'echo "unclosed\n' },
        [],
        true,
      ],
      [
        'a nested bash whose BASH_ENV file mvdan/sh cannot parse',
        `BASH_ENV=/env.sh bash -c 'git status'`,
        { '/env.sh': 'echo "unclosed\n' },
        [],
        true,
      ],
      [
        'a login bash whose /etc/profile evals text it cannot read, which may name another HOME for ~/.profile',
        `bash -lc 'git status'`,
        {
          '/etc/profile': 'eval "$x"\n',
          '/home/me/.profile': 'git fetch\n',
        },
        [],
        true,
      ],
      [
        'a login zsh, whose login files the walk does not follow',
        `zsh -lc 'git status'`,
        {},
        [],
        true,
      ],
      // zsh 5.9.1: a function `git` that ZDOTDIR's .zshrc or .zlogin defines runs for
      // `zsh -ic` and `zsh -lc` (/tmp/pkg-survey-2026-12-16/impl-9033b/real.out).
      [
        'an interactive zsh, whose interactive files the walk does not follow',
        `zsh -ic 'git status'`,
        {},
        [],
        true,
      ],
      [
        'an interactive bash whose rcfile is a name the walk does not know, which the line gives',
        `bash --rcfile "$x" -ic 'git status'`,
        {},
        ['unknown-text by bash'],
        true,
      ],
      // bash 5.3.9 under sudo 1.9.17p2: `export BASH_ENV=/tmp/env.sh; sudo -n bash -c` runs
      // no /tmp/env.sh, and `sudo -n --preserve-env=BASH_ENV bash -c` runs it (real.out).
      [
        'a nested bash under sudo, whose policy unsets BASH_ENV',
        `sudo -n bash -c 'git status'`,
        {},
        [],
        true,
      ],
      [
        'a nested bash under sudo -E, which drops BASH_ENV as env_delete says',
        `export BASH_ENV=/env.sh; sudo -E bash -c 'git status'`,
        { '/env.sh': 'eval "$x"\n' },
        [],
        true,
      ],
      [
        'a nested bash under sudo --preserve-env=BASH_ENV, which keeps the file the line names, read unless the rest puts bash in POSIX mode',
        `export BASH_ENV=/env.sh; sudo --preserve-env=BASH_ENV bash -c 'git status'`,
        { '/env.sh': 'git fetch\n' },
        ['unknown-text by bash'],
        true,
      ],
      [
        'a nested bash under sudo --preserve-env= of a list the walk does not know',
        `sudo --preserve-env="$l" bash -c 'git status'`,
        {},
        ['unknown-text by bash'],
        true,
      ],
      [
        'a nested bash under a rest that may hold any name, whose BASH_ENV env -u unsets',
        `export "$n"; env -u BASH_ENV bash -c 'git status'`,
        {},
        [],
        true,
      ],
      [
        'a nested bash under a rest that may hold any name, after unset BASH_ENV',
        `export "$n"; unset BASH_ENV; bash -c 'git status'`,
        {},
        [],
        true,
      ],
      [
        'a nested bash under a rest that may hold any name, whose env -u leaves it out of POSIX mode',
        `export "$n" BASH_ENV=/env.sh; env -u SHELLOPTS -u POSIXLY_CORRECT bash -c 'git status'`,
        { '/env.sh': 'git fetch\n' },
        [],
        true,
      ],
      [
        'a nested bash under a rest that may hold any name, which may hold BASH_ENV',
        `export "$n"; bash -c 'git status'`,
        {},
        ['unknown-text by bash'],
        true,
      ],
      // The file `.` reads on another machine is that host's, not the one the reader gives.
      [
        "a source on another machine of a file the host's reader gives",
        `ssh h '. /etc/bashrc; git status'`,
        { '/etc/bashrc': 'git fetch\n' },
        ['unknown-text by .'],
        true,
      ],
      [
        "a nested bash of another machine, whose startup files the host's reader cannot give",
        `ssh h 'bash -lc "git status"'`,
        { '/etc/profile': 'eval "$x"\n' },
        [],
        true,
      ],
      [
        'a nested bash under sudo on another machine',
        `ssh h 'sudo -n bash -c "git status"'`,
        {},
        [],
        true,
      ],
      [
        'a bash that docker exec starts in a container',
        `docker exec box bash -c 'git status'`,
        {},
        [],
        true,
      ],
    ] as const,
    ([shape, text, files, unwalked, shadowed]) =>
      test(`code in a startup file that the walk cannot read is a layer in front of the script: ${shape}`, async () => {
        // Act
        const items = await Array.fromAsync(
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk({
            ...START,
            read: reader((path) =>
              new Map<string, string>(Object.entries(files)).get(path),
            ),
          }),
        );

        // Assert
        assert.deepEqual(
          [
            items.flatMap((item) =>
              item.kind === 'unwalked'
                ? [`${item.reason} by ${item.by.name}`]
                : [],
            ),
            items.findLast((item) => item.kind === 'program')?.mayBeShadowed,
          ],
          [unwalked, shadowed],
        );
      }),
  );

  void test.each(
    [
      // bash, dash and zsh: /tmp, G=1, f-ran. A cd before ; may fail, so pwd's folder is
      // null (#8849 finding 14).
      [
        'a sourced file that cds, exports and declares a function called later',
        'bash',
        '. ./a.sh; pwd; f',
        [
          '0 /start . ./a.sh',
          '0 /start cd /tmp',
          '0 null pwd G=1',
          '0 null f G=1',
          '0 null git push G=1',
        ],
      ],
      [
        'zsh source of a file that cds, exports and declares a function',
        'zsh',
        'source ./a.sh; pwd; f',
        [
          '0 /start source ./a.sh',
          '0 /start cd /tmp',
          '0 null pwd G=1',
          '0 null f G=1',
          '0 null git push G=1',
        ],
      ],
      // dash: none-during|noenv; sh as bash: 2|2 (#8913,
      // /tmp/pkg-survey-2026-12-16/impl-8912/probe3.sh)
      [
        'sh G=2 . of a file, which dash keeps unexported and bash exported',
        'posix',
        'G=2 . ./env.sh; git push',
        ['0 /start . ./env.sh G=2', '0 /start git fetch', '0 /start git push'],
      ],
      // bash: 2|2
      [
        'bash in POSIX mode G=2 . of a file, which it keeps exported',
        'bash',
        'set -o posix; G=2 . ./env.sh; git push',
        [
          '0 /start set -o posix',
          '0 /start . ./env.sh G=2',
          '0 /start git fetch G=2',
          '0 /start git push G=2',
        ],
      ],
      // dash and sh as bash: the file's export of G holds after it (#8912)
      [
        'sh . of a file that cds, exports and declares a function',
        'posix',
        '. ./a.sh; pwd; f',
        [
          '0 /start . ./a.sh',
          '0 /start cd /tmp',
          '0 null pwd G=1',
          '0 null f G=1',
          '0 null git push G=1',
        ],
      ],
      // bash: f-ran
      [
        'a sourced file that sources another',
        'bash',
        '. ./b.sh; f',
        [
          '0 /start . ./b.sh',
          '0 /start . /start/a.sh',
          '0 /start cd /tmp',
          '0 null f G=1',
          '0 null git push G=1',
        ],
      ],
      // bash, dash and zsh: before|next; in a function: before|in-f
      [
        'a sourced file that returns early',
        'bash',
        '. ./r.sh; echo next',
        [
          '0 /start . ./r.sh',
          '0 /start echo before',
          '0 /start return',
          '0 /start echo next',
        ],
      ],
      [
        'a sourced file that returns early in a function',
        'bash',
        'f() { . ./r.sh; echo in-f; }; f',
        [
          '0 /start f',
          '0 /start . ./r.sh',
          '0 /start echo before',
          '0 /start return',
          '0 /start echo in-f',
        ],
      ],
      // bash: z; the walk joins the caller's parameters with those of a file that may have
      // run set
      [
        '. with arguments in bash of a file that runs set, whose parameters bash keeps',
        'bash',
        'set -- o; . ./sets.sh a; echo $1',
        [
          '0 /start set -- o',
          '0 /start . ./sets.sh a',
          '0 /start set -- z',
          '0 /start echo $1',
        ],
      ],
      // dash: z (it passes no arguments); sh as bash: z
      [
        '. with arguments in sh, where dash and bash differ',
        'posix',
        'set -- o; . ./sets.sh a; echo $1',
        [
          '0 /start set -- o',
          '0 /start . ./sets.sh a',
          '0 /start set -- z',
          '0 /start echo $1',
        ],
      ],
      // dash passes no words: o push; sh as bash: git push
      [
        ". with arguments in sh, whose file may get them or the caller's",
        'posix',
        'set -- o; . ./args.sh git',
        ['0 /start set -- o', '0 /start . ./args.sh git', '0 /start $1 push'],
      ],
      // bash: o push (a . with no words runs the file with the caller's)
      [
        ". with no arguments, whose file gets the caller's",
        'bash',
        'set -- o; . ./args.sh',
        ['0 /start set -- o', '0 /start . ./args.sh', '0 /start o push'],
      ],
      // bash: missing.sh: No such file or directory, st=1
      [
        'a file the reader does not give',
        'bash',
        'source missing.sh; git push',
        [
          '0 /start source missing.sh',
          'unwalked unknown-text',
          '0 null git push',
        ],
      ],
      // zsh: in-cwd; bash's bare name follows sourcepath, which the walk does not hold
      [
        'zsh source of a bare name, from the folder first',
        'zsh',
        'source a.sh; pwd',
        ['0 /start source a.sh', '0 /start cd /tmp', '0 null pwd G=1'],
      ],
      [
        'bash . of a bare name',
        'bash',
        '. a.sh',
        ['0 /start . a.sh', 'unwalked unknown-text'],
      ],
      // bash: in-cwd
      [
        'bash source -p PATH',
        'bash',
        'source -p /start a.sh; pwd',
        [
          '0 /start source -p /start a.sh',
          '0 /start cd /tmp',
          '0 null pwd G=1',
        ],
      ],
      [
        'a file that sources itself',
        'bash',
        '. ./self.sh',
        [
          '0 /start . ./self.sh',
          '0 /start . /start/self.sh',
          '0 /start . /start/self.sh',
          '0 /start . /start/self.sh',
          '0 /start . /start/self.sh',
          'unwalked depth',
        ],
      ],
      // bash: bashenv-ran|script
      [
        'a nested bash under BASH_ENV',
        'bash',
        `BASH_ENV=env.sh bash -c 'git push'`,
        [
          '0 /start bash -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // zsh: home-zshenv-ran|script; with -f, script
      [
        'a nested zsh, which reads /etc/zshenv and ~/.zshenv',
        'bash',
        `zsh -c 'git push'`,
        ['0 /start zsh -c git push', '1 /start git fetch', '1 /start git push'],
      ],
      [
        'a nested zsh -f, which reads /etc/zshenv only',
        'bash',
        `zsh -f -c 'git push'`,
        ['0 /start zsh -f -c git push', '1 /start git push'],
      ],
      [
        'a nested zsh -l, which reads more files',
        'bash',
        `zsh -l -c 'git push'`,
        [
          '0 /start zsh -l -c git push',
          '1 /start git fetch',
          '1 null git push',
        ],
      ],
    ] as const,
    ([shape, variant, text, expected]) =>
      test(`walks ${shape}`, async () => {
        // Act
        const items = await walked(text, variant);

        // Assert
        assert.deepEqual(items, expected);
      }),
  );

  // zsh's `set -A NAME WORD…` writes an array as `NAME=(…)` does, and a `readonly` in a
  // zsh function makes a local (#8908, #8910). Each comment is the real shell's output in
  // bwrap with `rm -rf *` run as `echo RM $PWD` (zsh 5.9.1 -f; rows in /tmp/pkg-survey-2026-12-16/impl-8908/).
  void test.each(
    [
      // zsh: RM /tmp
      [
        'a zsh set -A that writes the array a cd reads',
        'zsh',
        'x=/etc; set -A x /tmp; cd $x && rm -rf *',
        ['0 /start set -A x /tmp', '0 /start cd $x', '0 null rm -rf *'],
      ],
      // zsh: cd: string not in pwd: -e (x holds -e /tmp)
      [
        'a zsh set -A whose words after the name are elements, options too',
        'zsh',
        'x=/etc; set -A x -e /tmp; cd $x && rm -rf *',
        ['0 /start set -A x -e /tmp', '0 /start cd $x', '0 null rm -rf *'],
      ],
      // zsh: RM /tmp
      [
        'a zsh set -A after an -o and its name',
        'zsh',
        'x=/etc; set -o errexit -A x /tmp; cd $x && rm -rf *',
        [
          '0 /start set -o errexit -A x /tmp',
          '0 /start cd $x',
          '0 null rm -rf *',
        ],
      ],
      // zsh: RM /tmp (-s sorts the elements)
      [
        'a zsh set -sA that writes the array',
        'zsh',
        'x=/etc; set -sA x /tmp; cd $x && rm -rf *',
        ['0 /start set -sA x /tmp', '0 /start cd $x', '0 null rm -rf *'],
      ],
      // zsh: RM /tmp
      [
        'a zsh set +A that replaces the first element',
        'zsh',
        'x=(/etc /usr); set +A x /tmp; cd $x[1] && rm -rf *',
        ['0 /start set +A x /tmp', '0 /start cd $x[1]', '0 null rm -rf *'],
      ],
      // zsh: RM /etc; a word the walk does not know may be -A and a name
      [
        'a zsh set of a word the walk does not know',
        'zsh',
        'x=/etc; set $y /tmp; cd $x && rm -rf *',
        ['0 /start set $y /tmp', '0 /start cd $x', '0 null rm -rf *'],
      ],
      // zsh: RM /etc (x holds -A y)
      [
        'a zsh set -A whose second -A is an element',
        'zsh',
        'y=/etc; set -A x -A y; cd $y && rm -rf *',
        ['0 /start set -A x -A y', '0 /start cd /etc', '0 /etc rm -rf *'],
      ],
      // zsh: not an identifier: /tmp, with $n unset; a NAME the walk does not know may
      // name any variable
      [
        'a zsh set -A of a name the walk does not know',
        'zsh',
        'x=/etc; set -A $n /tmp; cd $x && rm -rf *',
        ['0 /start set -A $n /tmp', '0 /start cd $x', '0 null rm -rf *'],
      ],
      // zsh: RM /a/b
      [
        'a zsh set -A of the cdpath array a cd reads',
        'zsh',
        'set -A cdpath /a; cd b && rm -rf *',
        ['0 /start set -A cdpath /a', '0 /start cd b', '0 null rm -rf *'],
      ],
      // zsh: cd: no such file or directory: b (cdpath is empty)
      [
        'a zsh set -A with no words, which empties cdpath',
        'zsh',
        'cdpath=(/a); set -A cdpath; cd b && rm -rf *',
        ['0 /start set -A cdpath', '0 /start cd b', '0 /start/b rm -rf *'],
      ],
      // zsh: cd: no such file or directory: b
      [
        'a zsh set +A with no words, which keeps an empty cdpath',
        'zsh',
        'set +A cdpath; cd b && rm -rf *',
        ['0 /start set +A cdpath', '0 /start cd b', '0 /start/b rm -rf *'],
      ],
      // zsh: RM /a/b
      [
        'a zsh set +A with no words, which keeps the elements of cdpath',
        'zsh',
        'cdpath=(/a); set +A cdpath; cd b && rm -rf *',
        ['0 /start set +A cdpath', '0 /start cd b', '0 null rm -rf *'],
      ],
      // zsh: RM /etc
      [
        'a readonly in a zsh function, which makes a local',
        'zsh',
        'x=/etc; f() { readonly x=/tmp; }; f; cd "$x" && rm -rf *',
        ['0 /start f', '0 /start cd /etc', '0 /etc rm -rf *'],
      ],
      // zsh: RM /tmp
      [
        'a readonly -g in a zsh function, which writes the caller',
        'zsh',
        'x=/etc; f() { readonly -g x=/tmp; }; f; cd "$x" && rm -rf *',
        ['0 /start f', '0 /start cd /tmp', '0 /tmp rm -rf *'],
      ],
      // bash: RM /tmp; bash writes the caller's
      [
        'a readonly in a bash function, which writes the caller',
        'bash',
        'x=/etc; f() { readonly x=/tmp; }; f; cd "$x" && rm -rf *',
        ['0 /start f', '0 /start cd /tmp', '0 /tmp rm -rf *'],
      ],
    ] as const,
    ([shape, variant, text, expected]) =>
      test(`walks ${shape}`, async () => {
        // Act
        const items = await walked(text, variant);

        // Assert
        assert.deepEqual(items, expected);
      }),
  );

  // Each row's real-shell output is in /tmp/pkg-survey-2026-12-16/impl-8849-read2/rows.out
  // (bash 5.3.9, dash 0.5.13, zsh 5.9.1); `files` adds to FILES, or takes a file away (null).
  void test.each(
    [
      // bash: No such file or directory|or
      [
        'a . whose file no shell can read, which fails',
        'bash',
        '. ./missing.sh && git push || git fetch',
        {},
        ['0 /start . ./missing.sh', '0 /start git fetch'],
      ],
      // bash: st=1
      [
        'a . whose file no shell can read, after which bash goes on',
        'bash',
        '. ./missing.sh; git push',
        {},
        ['0 /start . ./missing.sh', '0 /start git push'],
      ],
      // bash: or. The walk knows the status of the . alone, so f may pass or fail.
      [
        'a function whose last command is a failing .',
        'bash',
        'f() { . ./missing.sh; }; f && git push || git fetch',
        {},
        [
          '0 /start f',
          '0 /start . ./missing.sh',
          '0 /start git push',
          '0 /start git fetch',
        ],
      ],
      // bash --posix, sh as bash, dash: the shell ends
      [
        'a failing . in POSIX mode, which ends the shell',
        'bash',
        'set -o posix; . ./missing.sh; git push',
        {},
        ['0 /start set -o posix', '0 /start . ./missing.sh'],
      ],
      [
        'a failing . in sh, which ends the shell',
        'posix',
        '. ./missing.sh; git push',
        {},
        ['0 /start . ./missing.sh'],
      ],
      // bash --posix: st=1; dash: st=2
      [
        'a failing command . in sh, after which sh goes on',
        'posix',
        'command . ./missing.sh; git push',
        {},
        ['0 /start . ./missing.sh', '0 /start git push'],
      ],
      // zsh: or
      [
        'a failing zsh source',
        'zsh',
        'source ./missing.sh && git push || git fetch',
        {},
        ['0 /start source ./missing.sh', '0 /start git fetch'],
      ],
      // bash: in-sub
      [
        'bash . of a bare name, from the first PATH entry that has it',
        'bash',
        'PATH=/start/sub:/start; . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // bash: in-cwd
      [
        'bash . of a bare name past a PATH entry without it',
        'bash',
        'PATH=/start/nope:/start; . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git fetch'],
      ],
      // bash: in-cwd, st=0
      [
        'bash . of a bare name in no PATH entry, from the folder',
        'bash',
        'PATH=/nope; . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git fetch'],
      ],
      // bash --posix: file not found, the shell ends
      [
        'bash . of a bare name in no PATH entry in POSIX mode',
        'bash',
        'set -o posix; PATH=/nope; . bare.sh; git push',
        {},
        ['0 /start set -o posix', '0 /start . bare.sh'],
      ],
      // bash: in-cwd
      [
        'bash . of a bare name with sourcepath off, from the folder',
        'bash',
        'shopt -u sourcepath; PATH=/start/sub; . bare.sh',
        {},
        [
          '0 /start shopt -u sourcepath',
          '0 /start . bare.sh',
          '0 /start git fetch',
        ],
      ],
      // bash: file not found, st=1
      [
        'bash source -p of a list without the name, with no folder after it',
        'bash',
        'source -p /nope bare.sh && git push || git fetch',
        {},
        ['0 /start source -p /nope bare.sh', '0 /start git fetch'],
      ],
      // dash, sh as bash: not found, the shell ends
      [
        'sh . of a bare name in PATH',
        'posix',
        'PATH=/start/nope:/start/sub; . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // zsh: in-cwd
      [
        'zsh source of a bare name, from the folder before PATH',
        'zsh',
        'PATH=/start/sub; source bare.sh',
        {},
        ['0 /start source bare.sh', '0 /start git fetch'],
      ],
      // zsh: in-sub
      [
        'zsh . of a bare name, from PATH',
        'zsh',
        'PATH=/start/nope:/start/sub; . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // bash: s
      [
        'a nested bash whose BASH_ENV file no shell can read',
        'bash',
        `BASH_ENV=missing.sh bash -c 'git push'`,
        {},
        ['0 /start bash -c git push', '1 /start git push'],
      ],
      // bash: etc-profile|bash_login|s (no ~/.bash_profile)
      [
        'a nested bash -l, which reads /etc/profile and the first of its login files',
        'bash',
        `bash -l -c 'git push'`,
        {},
        [
          '0 /start bash -l -c git push',
          '1 /start echo etc-profile',
          '1 /start echo bash-login',
          '1 /start git push',
        ],
      ],
      [
        'a nested bash --login',
        'bash',
        `bash --login -c 'git push'`,
        {},
        [
          '0 /start bash --login -c git push',
          '1 /start echo etc-profile',
          '1 /start echo bash-login',
          '1 /start git push',
        ],
      ],
      // bash: etc-profile|bash_profile|envfile|s
      [
        'a nested bash -l, which reads BASH_ENV after its login files',
        'bash',
        `BASH_ENV=/start/env.sh bash -l -c 'git push'`,
        {},
        [
          '0 /start bash -l -c git push',
          '1 /start echo etc-profile',
          '1 /start echo bash-login',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // bash: s
      [
        'a nested bash --noprofile -l',
        'bash',
        `bash --noprofile -l -c 'git push'`,
        {},
        ['0 /start bash --noprofile -l -c git push', '1 /start git push'],
      ],
      // bash: bashrc|s
      [
        'a nested bash -i, which reads ~/.bashrc',
        'bash',
        `bash -i -c 'git push'`,
        {},
        [
          '0 /start bash -i -c git push',
          '1 /start echo bashrc',
          '1 /start git push',
        ],
      ],
      // bash: etc-bashrc|bashrc|s on a build that reads /etc/bashrc; Debian's reads /etc/bash.bashrc
      [
        'a nested bash -i where a system bashrc is there, which a build may read',
        'bash',
        `bash -i -c 'git push'`,
        { '/etc/bashrc': 'git status\n' },
        ['0 /start bash -i -c git push', '1 null git push'],
      ],
      // bash: s
      [
        'a nested bash --norc -i',
        'bash',
        `bash --norc -i -c 'git push'`,
        {},
        ['0 /start bash --norc -i -c git push', '1 /start git push'],
      ],
      // bash: rcfile|s
      [
        'a nested bash --rcfile FILE -i',
        'bash',
        `bash --rcfile /start/rc -i -c 'git push'`,
        {},
        [
          '0 /start bash --rcfile /start/rc -i -c git push',
          '1 /start echo rcfile',
          '1 /start git push',
        ],
      ],
      // bash: etc-profile|bash_profile|s
      [
        'a nested bash -l -i, which reads no bashrc',
        'bash',
        `bash -l -i -c 'git push'`,
        {},
        [
          '0 /start bash -l -i -c git push',
          '1 /start echo etc-profile',
          '1 /start echo bash-login',
          '1 /start git push',
        ],
      ],
      // bash --posix -i: envfile|s
      [
        'a nested bash --posix -i, which reads ENV',
        'bash',
        `ENV=/start/env.sh bash --posix -i -c 'git push'`,
        {},
        [
          '0 /start bash --posix -i -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // dash, sh as bash: etc-profile|dot-profile|s
      [
        'a nested sh -l, which reads /etc/profile and ~/.profile, and no ENV',
        'bash',
        `ENV=/start/env.sh sh -l -c 'git push'`,
        {},
        [
          '0 /start sh -l -c git push',
          '1 /start echo etc-profile',
          '1 /start echo dot-profile',
          '1 /start git push',
        ],
      ],
      // dash, sh as bash: envfile|s
      [
        'a nested sh -i, which reads ENV',
        'bash',
        `ENV=/start/env.sh sh -i -c 'git push'`,
        {},
        [
          '0 /start sh -i -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // zsh: etc-zshenv|s
      [
        'a nested zsh -o norcs',
        'bash',
        `zsh -o norcs -c 'git push'`,
        {},
        ['0 /start zsh -o norcs -c git push', '1 /start git push'],
      ],
      // zsh: home-zshenv|s, and the login files
      [
        'a nested zsh --login',
        'bash',
        `zsh --login -c 'git push'`,
        {},
        [
          '0 /start zsh --login -c git push',
          '1 /start git fetch',
          '1 null git push',
        ],
      ],
      // zsh: etc-zshenv|s
      [
        'a nested zsh whose /etc/zshenv runs set +o rcs',
        'bash',
        `zsh -c 'git push'`,
        { '/etc/zshenv': 'set +o rcs\n' },
        [
          '0 /start zsh -c git push',
          '1 /start set +o rcs',
          '1 /start git push',
        ],
      ],
      // zsh: zd-zshenv|s
      [
        'a nested zsh whose /etc/zshenv sets ZDOTDIR',
        'bash',
        `zsh -c 'git push'`,
        {
          '/etc/zshenv': 'ZDOTDIR=/start/zd\n',
          '/start/zd/.zshenv': 'git pull\n',
        },
        ['0 /start zsh -c git push', '1 /start git pull', '1 /start git push'],
      ],
      // zsh 5.9.1 with both there reads only the one of its build (/etc/zshenv)
      [
        'a nested zsh where both global zshenv paths are there',
        'bash',
        `zsh -c 'git push'`,
        { '/etc/zsh/zshenv': 'git pull\n' },
        ['0 /start zsh -c git push', '1 null git push'],
      ],
      [
        'a nested zsh where only /etc/zsh/zshenv is there',
        'bash',
        `zsh -c 'git push'`,
        { '/etc/zshenv': null, '/etc/zsh/zshenv': 'git pull\n' },
        [
          '0 /start zsh -c git push',
          '1 /start git pull',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // zsh: home-zshenv|s
      [
        'a nested zsh where no global zshenv is there',
        'bash',
        `zsh -c 'git push'`,
        { '/etc/zshenv': null },
        ['0 /start zsh -c git push', '1 /start git fetch', '1 /start git push'],
      ],
      // zsh: s (an unreadable ~/.zshenv is skipped)
      [
        'a nested zsh whose ~/.zshenv no shell can read',
        'bash',
        `zsh -c 'git push'`,
        { '/home/me/.zshenv': null },
        ['0 /start zsh -c git push', '1 /start git push'],
      ],
      // dash: source: not found|after; sh as bash: the shell ends
      [
        'a failing source in sh, which may be dash, where it is no builtin',
        'posix',
        'source ./missing.sh; git push',
        {},
        ['0 /start source ./missing.sh', '0 /start git push'],
      ],
      // bash: the shell ends in POSIX mode, else goes on
      [
        'a failing . where POSIX mode is not known',
        'bash',
        'set -o "$o"; . ./missing.sh; git push',
        {},
        ['0 /start set -o $o', '0 /start . ./missing.sh', '0 /start git push'],
      ],
      // bash +O sourcepath: in-cwd. A flag that changes sourcepath leaves it unknown.
      [
        'bash . of a bare name in a bash whose flag turns sourcepath off',
        'bash',
        `bash +O sourcepath -c 'PATH=/start/sub; . bare.sh'`,
        {},
        [
          '0 /start bash +O sourcepath -c PATH=/start/sub; . bare.sh',
          '1 /start . bare.sh',
          'unwalked unknown-text',
        ],
      ],
      [
        'bash . of a bare name after a shopt of a name the walk does not know',
        'bash',
        'shopt -u "$o"; PATH=/start/sub; . bare.sh',
        {},
        ['0 /start shopt -u $o', '0 /start . bare.sh', 'unwalked unknown-text'],
      ],
      // bash: shopt -u -- sourcepath; in-cwd
      [
        'bash . of a bare name after shopt -u -- of a name the walk does not know',
        'bash',
        'shopt -u -- "$o"; PATH=/start/sub; . bare.sh',
        {},
        [
          '0 /start shopt -u -- $o',
          '0 /start . bare.sh',
          'unwalked unknown-text',
        ],
      ],
      // bash: home-env|s
      [
        'a nested bash whose BASH_ENV holds a $',
        'bash',
        `BASH_ENV='$HOME/env.sh' bash -c 'git push'`,
        {},
        [
          '0 /start bash -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      [
        'a nested bash under BASH_ENV whose POSIX mode is not known',
        'bash',
        `BASH_ENV=/start/env.sh bash -o "$o" -c 'git push'`,
        {},
        [
          '0 /start bash -o $o -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
    ] as const,
    ([shape, variant, text, files, expected]) =>
      test(`walks ${shape}`, async () => {
        // Act
        const items = await walked(text, variant, files);

        // Assert
        assert.deepEqual(items, expected);
      }),
  );

  // The rows of the review of #8849 part 1 (~/.claude/scratch/review/8849-part1.md), each
  // with the real shells' output of the review (/tmp/pkg-survey-2026-12-16/review-8849-read)
  // or of /tmp/pkg-survey-2026-12-16/impl-8849-read3/p1.sh to p3.sh (bash 5.3.9, zsh 5.9.1);
  // a file of `files` that the reader cannot read throws Node's error of its code.
  void test.each(
    [
      // bash, dash: push after v.sh alone (review real3.out push-b)
      [
        'a . that fails on one pass of a loop and reads its file on the next',
        'bash',
        'for f in m v; do . "/start/$f.sh" && git push; done',
        { '/start/v.sh': 'G=1\n' },
        [
          '0 /start . /start/m.sh',
          '0 /start . /start/v.sh',
          '0 /start git push',
        ],
      ],
      // bash: push on the second read (review real3.out)
      [
        'a file sourced twice whose . fails on the first read and reads its file on the second',
        'bash',
        'D=a; . /start/x.sh; D=b; . /start/x.sh',
        {
          '/start/x.sh': '. "/start/$D/inner.sh" && git push\n',
          '/start/b/inner.sh': 'G=1\n',
        },
        [
          '0 /start . /start/x.sh',
          '0 /start . /start/a/inner.sh',
          '0 /start . /start/x.sh',
          '0 /start . /start/b/inner.sh',
          '0 /start git push',
        ],
      ],
      // bash, bash --posix, dash, zsh: in-sub (review real1.out PATH prefix)
      [
        'a . whose own PATH assignment is the one its search reads',
        'bash',
        'PATH=/nope; PATH=/start/sub . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      [
        'an sh . whose own PATH assignment is the one its search reads',
        'posix',
        'PATH=/nope; PATH=/start/sub . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      [
        'a zsh . whose own PATH assignment is the one its search reads',
        'zsh',
        'PATH=/nope; PATH=/start/sub . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // bash --posix: after=2
      [
        'a . in POSIX mode, which keeps its own assignment after it',
        'bash',
        'set -o posix; X=/tmp; X=/start/sub . ./f.sh; git -C "$X" fetch',
        { '/start/f.sh': 'git -C "$X" push\n' },
        [
          '0 /start set -o posix',
          '0 /start . ./f.sh',
          '0 /start git -C /start/sub push',
          '0 /start git -C /start/sub fetch',
        ],
      ],
      [
        'a . whose own assignment is exported to the commands of its file',
        'bash',
        'G=2 . ./f.sh',
        { '/start/f.sh': 'git push\n' },
        ['0 /start . ./f.sh G=2', '0 /start git push G=2'],
      ],
      // bash: in-home-bin (review real1.out)
      [
        'a bash . that searches a PATH entry that starts with ~ in HOME',
        'bash',
        `PATH='~/bin'; . bare.sh`,
        { '/home/me/bin/bare.sh': 'git pull\n' },
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // dash: not found, the shell ends
      [
        'an sh . that searches a PATH entry that starts with ~ as written, and ends the shell',
        'posix',
        `PATH='~/bin'; . bare.sh; git push`,
        { '/home/me/bin/bare.sh': 'git pull\n' },
        ['0 /start . bare.sh'],
      ],
      // bash --posix: in-sub
      [
        'a . in POSIX mode that searches a PATH entry that starts with ~ as written',
        'bash',
        `set -o posix; PATH='~/bin:/start/sub'; . bare.sh`,
        { '/home/me/bin/bare.sh': 'git push\n' },
        ['0 /start set -o posix', '0 /start . bare.sh', '0 /start git pull'],
      ],
      // zsh: in-sub
      [
        'a zsh . that searches a PATH entry that starts with ~ as written',
        'zsh',
        `PATH='~/bin:/start/sub'; . bare.sh`,
        { '/home/me/bin/bare.sh': 'git push\n' },
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // bash reads the passwd entry, which the walk does not know
      [
        'a bash . that searches a PATH entry that starts with ~ with HOME unset',
        'bash',
        `unset HOME; PATH='~/bin:/start/sub'; . bare.sh`,
        {},
        ['0 /start unset HOME', '0 /start . bare.sh', 'unwalked unknown-text'],
      ],
      // bash: env-ran (review real2.out)
      [
        'a nested bash whose BASH_ENV starts with ~',
        'bash',
        `BASH_ENV='~/env.sh' bash -c 'git push'`,
        { '/home/me/env.sh': 'git fetch\n' },
        [
          '0 /start bash -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      [
        'an interactive sh whose ENV starts with ~, which bash expands and dash does not',
        'bash',
        `ENV='~/env.sh' sh -i -c 'git push'`,
        { '/home/me/env.sh': 'git fetch\n' },
        [
          '0 /start sh -i -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      // bash --posix -i: env-ran
      [
        'an interactive bash in POSIX mode whose ENV starts with ~',
        'bash',
        `ENV='~/env.sh' bash --posix -i -c 'git push'`,
        { '/home/me/env.sh': 'git fetch\n' },
        [
          '0 /start bash --posix -i -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // dash: yes; bash --posix: is a directory|st=1, goes on
      [
        'an sh . of a folder, which dash reads as empty and bash fails without ending the shell',
        'posix',
        '. ./dirent && git push',
        { '/start/dirent': { code: 'EISDIR' } },
        ['0 /start . ./dirent', '0 /start git push'],
      ],
      // zsh: yes|st=0 (probe p1.out)
      [
        'a zsh source of a folder, which zsh reads as an empty file',
        'zsh',
        'source ./dirent && git push || git fetch',
        { '/start/dirent': { code: 'EISDIR' } },
        ['0 /start source ./dirent', '0 /start git push', '0 /start git fetch'],
      ],
      // bash: is a directory|st=1
      [
        'a bash . of a folder, which fails',
        'bash',
        '. ./dirent && git push || git fetch',
        { '/start/dirent': { code: 'EISDIR' } },
        ['0 /start . ./dirent', '0 /start git fetch'],
      ],
      // bash --posix: is a directory|st=1, after
      [
        'a . of a folder in POSIX mode, which fails and goes on',
        'bash',
        'set -o posix; . ./dirent; git push',
        { '/start/dirent': { code: 'EISDIR' } },
        ['0 /start set -o posix', '0 /start . ./dirent', '0 /start git push'],
      ],
      // zsh: permission denied|st=127, GIT_DIR unset (probe p2.out lock); a folder it cannot search is skipped (p3.out nox)
      [
        'a zsh . whose search meets a file it cannot read, which may stop it',
        'zsh',
        'PATH=/start/lockd:/start/sub; . bare.sh; git push',
        { '/start/lockd/bare.sh': { code: 'EACCES' } },
        ['0 /start . bare.sh', 'unwalked unknown-text', '0 null git push'],
      ],
      [
        'an sh . whose search meets a file it cannot read, which dash may stop at',
        'posix',
        'PATH=/start/lockd:/start/sub; . bare.sh; git push',
        { '/start/lockd/bare.sh': { code: 'EACCES' } },
        ['0 /start . bare.sh', 'unwalked unknown-text', '0 null git push'],
      ],
      // bash: in-sub (probe p1.out lock)
      [
        'a bash . whose search skips a file it cannot read',
        'bash',
        'PATH=/start/lockd:/start/sub; . bare.sh',
        { '/start/lockd/bare.sh': { code: 'EACCES' } },
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // zsh: in-sub (probe p2.out loopd)
      [
        'a zsh . whose search skips a loop of links',
        'zsh',
        'PATH=/start/loopd:/start/sub; . bare.sh',
        { '/start/loopd/bare.sh': { code: 'ELOOP' } },
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // zsh: in-sub (probe p2.out file/f)
      [
        'a zsh . whose search skips a path through a file',
        'zsh',
        'PATH=/start/file:/start/sub; . bare.sh',
        { '/start/file/bare.sh': { code: 'ENOTDIR' } },
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // zsh: in-sub (probe p2.out isdir)
      [
        'a zsh . whose search skips a folder',
        'zsh',
        'PATH=/start/isdir:/start/sub; . bare.sh',
        { '/start/isdir/bare.sh': { code: 'EISDIR' } },
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // zsh: permission denied|st=127 (probe p3.out)
      [
        'a zsh . of a file it cannot read, which fails',
        'zsh',
        '. ./locked.sh && git push || git fetch',
        { '/start/locked.sh': { code: 'EACCES' } },
        ['0 /start . ./locked.sh', '0 /start git fetch'],
      ],
      // bash --posix: Too many levels of symbolic links, no st (probe p1.out)
      [
        'a . of a loop of links in POSIX mode, which ends the shell',
        'bash',
        'set -o posix; . ./loop.sh; git push',
        { '/start/loop.sh': { code: 'ELOOP' } },
        ['0 /start set -o posix', '0 /start . ./loop.sh'],
      ],
      // bash --posix -i: after (review real1.out -i)
      [
        'an interactive bash in POSIX mode, whose failing . goes on',
        'bash',
        `bash --posix -i -c '. ./missing.sh; git push'`,
        {},
        [
          '0 /start bash --posix -i -c . ./missing.sh; git push',
          '1 /start . ./missing.sh',
          '1 /start git push',
        ],
      ],
      [
        'an interactive sh, whose failing . bash goes on after and dash ends',
        'bash',
        `sh -i -c '. ./missing.sh; git push'`,
        {},
        [
          '0 /start sh -i -c . ./missing.sh; git push',
          '1 /start . ./missing.sh',
          '1 /start git push',
        ],
      ],
      [
        'a nested sh, whose failing . ends it',
        'bash',
        `sh -c '. ./missing.sh; git push'`,
        {},
        ['0 /start sh -c . ./missing.sh; git push', '1 /start . ./missing.sh'],
      ],
      // zsh: the line after the . on both passes (review real1.out break)
      [
        'a zsh . of a file that breaks, which does not leave the loop around it',
        'zsh',
        'for i in 1 2; do . ./brk.sh; git push; done; git fetch',
        { '/start/brk.sh': 'break\n' },
        [
          '0 /start . ./brk.sh',
          '0 /start break',
          '0 /start git push',
          '0 /start git fetch',
        ],
      ],
      // bash, dash: end
      [
        'a bash . of a file that breaks, which leaves the loop around it',
        'bash',
        'for i in 1 2; do . ./brk.sh; git push; done; git fetch',
        { '/start/brk.sh': 'break\n' },
        ['0 /start . ./brk.sh', '0 /start break', '0 /start git fetch'],
      ],
      // zsh: home-zshenv (review real2.out row 2)
      [
        'a nested zsh with HOME unset, which reads the zshenv of the passwd entry',
        'bash',
        `env -u HOME zsh -c 'git push'`,
        {},
        ['0 /start zsh -c git push', '1 null git push'],
      ],
      // #9051: env -i leaves no HOME, so the shell reads the file of the passwd entry's folder.
      [
        'a nested zsh after env -i, which reads the zshenv of the passwd entry',
        'bash',
        `env -i zsh -c 'git push'`,
        {},
        ['0 /start zsh -c git push', '1 null git push'],
      ],
      [
        'a nested bash -i after env -i, which reads the bashrc of the passwd entry',
        'bash',
        `env -i bash -i -c 'git push'`,
        {},
        ['0 /start bash -i -c git push', '1 null git push'],
      ],
      [
        'a nested bash -l after env -i, which reads the profile of the passwd entry',
        'bash',
        `env -i bash -l -c 'git push'`,
        {},
        [
          '0 /start bash -l -c git push',
          '1 /start echo etc-profile',
          '1 null git push',
        ],
      ],
      [
        'a nested zsh whose HOME the walk does not know, which the line may have chosen',
        'bash',
        `read x; HOME="$x" zsh -c 'git push'`,
        {},
        [
          '0 /start read x',
          '0 /start zsh -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      [
        'a nested zsh whose ZDOTDIR the walk does not know, which the line may have chosen',
        'bash',
        `read x; ZDOTDIR="$x" zsh -c 'git push'`,
        {},
        [
          '0 /start read x',
          '0 /start zsh -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      // bash -p: script (probe p1.out)
      [
        'a privileged bash, which reads no BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh bash -p -c 'git push'`,
        {},
        ['0 /start bash -p -c git push', '1 /start git push'],
      ],
      // bash -o privileged: script
      [
        'a bash -o privileged, which reads no BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh bash -o privileged -c 'git push'`,
        {},
        ['0 /start bash -o privileged -c git push', '1 /start git push'],
      ],
      [
        'a bash whose +p turns privileged off again, which reads BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh bash -p +p -c 'git push'`,
        {},
        [
          '0 /start bash -p +p -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // zsh -p: script
      [
        'a privileged zsh, which reads no ~/.zshenv',
        'bash',
        `zsh -p -c 'git push'`,
        {},
        ['0 /start zsh -p -c git push', '1 /start git push'],
      ],
      // zsh -o privileged: script
      [
        'a zsh --privileged, which reads no ~/.zshenv',
        'bash',
        `zsh --privileged -c 'git push'`,
        {},
        ['0 /start zsh --privileged -c git push', '1 /start git push'],
      ],
      [
        'a bash -o of a name the walk does not know with no BASH_ENV',
        'bash',
        `bash -o "$o" -c 'git push'`,
        {},
        ['0 /start bash -o $o -c git push', '1 /start git push'],
      ],
      // bash -l: Permission denied|script (probe p3.out)
      [
        'a login bash whose ~/.bash_profile it cannot read, which reads no file after it',
        'bash',
        `bash -l -c 'git push'`,
        { '/home/me/.bash_profile': { code: 'EACCES' } },
        [
          '0 /start bash -l -c git push',
          '1 /start echo etc-profile',
          '1 /start git push',
        ],
      ],
      // bash -l: is a directory|script (probe p3.out)
      [
        'a login bash whose ~/.bash_profile is a folder, which reads no file after it',
        'bash',
        `bash -l -c 'git push'`,
        { '/home/me/.bash_profile': { code: 'EISDIR' } },
        [
          '0 /start bash -l -c git push',
          '1 /start echo etc-profile',
          '1 /start git push',
        ],
      ],
      // zsh: in-sub|yes (review real3.out)
      [
        'a zsh . after a write to the array path, which PATH is tied to',
        'zsh',
        'PATH=/start/nope; path=(/start/sub); . bare.sh && git push',
        {},
        ['0 /start . bare.sh', 'unwalked unknown-text', '0 null git push'],
      ],
      [
        'a zsh . after a write to PATH that follows one to path',
        'zsh',
        'path=(/start/nope); PATH=/start/sub; . bare.sh',
        {},
        ['0 /start . bare.sh', '0 /start git pull'],
      ],
      // zsh: in-sub|st=0 (review real1.out pathdirs)
      [
        'a zsh . of a name with a / under path_dirs, which searches PATH too',
        'zsh',
        'setopt pathdirs; PATH=/start; . sub/bare.sh && git push',
        {},
        [
          '0 /start setopt pathdirs',
          '0 /start . sub/bare.sh',
          'unwalked unknown-text',
          '0 null git push',
        ],
      ],
      [
        'a zsh . of a name with a / after set -Q, the letter of path_dirs',
        'zsh',
        'set -Q; PATH=/start; . sub/bare.sh && git push',
        {},
        [
          '0 /start set -Q',
          '0 /start . sub/bare.sh',
          'unwalked unknown-text',
          '0 null git push',
        ],
      ],
      [
        'a zsh . of a name that starts with ./ under path_dirs, which no search takes',
        'zsh',
        'setopt pathdirs; . ./sub/bare.sh',
        {},
        [
          '0 /start setopt pathdirs',
          '0 /start . ./sub/bare.sh',
          '0 /start git pull',
        ],
      ],
      // bash: the error, then after (review w3.out)
      [
        'a sourced file mvdan/sh cannot parse',
        'bash',
        '. ./bad.sh; git push',
        { '/start/bad.sh': 'echo "unclosed\n' },
        ['0 /start . ./bad.sh', 'unwalked unknown-text', '0 null git push'],
      ],
      // zsh runs it
      [
        'a nested zsh whose ~/.zshenv mvdan/sh cannot parse, a layer in front of the script that the walk does not see',
        'bash',
        `zsh -c 'git push'`,
        { '/home/me/.zshenv': 'if [[ -z $X ]] { export X=1 }\n' },
        ['0 /start zsh -c git push', '1 null git push'],
      ],
      // bash: bash_profile|script (probe p1.out)
      [
        'a bash that exec -a names with a leading -, a login shell',
        'bash',
        `exec -a -bash bash -c 'git push'`,
        {},
        [
          '0 /start bash -c git push',
          '1 /start echo etc-profile',
          '1 /start echo bash-login',
          '1 /start git push',
        ],
      ],
      // bash: bash_profile|script
      [
        'a bash that exec -l runs, a login shell',
        'bash',
        `exec -l bash -c 'git push'`,
        {},
        [
          '0 /start bash -c git push',
          '1 /start echo etc-profile',
          '1 /start echo bash-login',
          '1 /start git push',
        ],
      ],
      [
        'a bash that exec -a names with a word the walk does not know',
        'bash',
        `exec -a "$n" bash -c 'git push'`,
        {},
        [
          '0 /start bash -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      [
        'a bash that exec -a names without a leading -',
        'bash',
        `exec -a mybash bash -c 'git push'`,
        {},
        ['0 /start bash -c git push', '1 /start git push'],
      ],
      // #8943: bash named sh acts like sh (probes in /tmp/pkg-survey-2026-12-16/impl-8943,
      // p1.sh to p3.sh and pair.mts on w2.json, bash 5.3.9, zsh 5.9.1, dash 0.5.13).
      // bash: script (p2.sh C0b)
      [
        'a bash that exec -a names sh, which reads no BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh exec -a sh bash -c 'git push'`,
        {},
        ['0 /start bash -c git push', '1 /start git push'],
      ],
      // bash: script (p1.sh P6c)
      [
        'a bash that env -a names sh, which reads no BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh env -a sh bash -c 'git push'`,
        {},
        ['0 /start bash -c git push', '1 /start git push'],
      ],
      [
        'a bash that env --argv0 names sh, which reads no BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh env --argv0=sh bash -c 'git push'`,
        {},
        ['0 /start bash -c git push', '1 /start git push'],
      ],
      // bash: posix on (p1.sh P1b)
      [
        'a bash that exec -a names a path to sh, which acts like sh by its base name',
        'bash',
        `BASH_ENV=/start/env.sh exec -a /x/sh bash -c 'git push'`,
        {},
        ['0 /start bash -c git push', '1 /start git push'],
      ],
      // bash: posix off (p1.sh P1d)
      [
        'a bash that exec -a names shx, which reads BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh exec -a shx bash -c 'git push'`,
        {},
        [
          '0 /start bash -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      [
        'a bash that exec -a names with a word the walk does not know, which may read BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh exec -a "$n" bash -c 'git push'`,
        {},
        [
          '0 /start bash -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      // bash named sh: dot-profile, named bash: bash-login (p1.sh P4b, P6b)
      [
        'a bash -l that exec -a names with a word the walk does not know, which may read either login file',
        'bash',
        `exec -a "$n" bash -l -c 'git push'`,
        {},
        [
          '0 /start bash -l -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      // bash: PROFILE|script (p1.sh P4)
      [
        'a bash that exec -a names -sh, a login sh that reads ~/.profile',
        'bash',
        `exec -a -sh bash -c 'git push'`,
        {},
        [
          '0 /start bash -c git push',
          '1 /start echo etc-profile',
          '1 /start echo dot-profile',
          '1 /start git push',
        ],
      ],
      // bash: PROFILE|script (p1.sh P4b)
      [
        'a bash -l that exec -a names sh, which reads ~/.profile',
        'bash',
        `exec -a sh bash -l -c 'git push'`,
        {},
        [
          '0 /start bash -l -c git push',
          '1 /start echo etc-profile',
          '1 /start echo dot-profile',
          '1 /start git push',
        ],
      ],
      // bash: script (p1.sh P4d)
      [
        'a bash --noprofile -l that exec -a names sh, which reads no file',
        'bash',
        `exec -a sh bash --noprofile -l -c 'git push'`,
        {},
        ['0 /start bash --noprofile -l -c git push', '1 /start git push'],
      ],
      // bash: script (p1.sh P4c)
      [
        'a bash --posix -l that exec -a names sh, which reads no file',
        'bash',
        `exec -a sh bash --posix -l -c 'git push'`,
        {},
        ['0 /start bash --posix -l -c git push', '1 /start git push'],
      ],
      // bash: ENVFILE|script (p1.sh P5, P5b)
      [
        'a bash -i --norc that exec -a names sh, which reads ENV and no bashrc',
        'bash',
        `ENV=/start/env.sh exec -a sh bash --norc -i -c 'git push'`,
        {},
        [
          '0 /start bash --norc -i -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      // bash: script (p1.sh P5d)
      [
        'a bash -p -i that exec -a names sh, which reads no ENV',
        'bash',
        `ENV=/start/env.sh exec -a sh bash -p -i -c 'git push'`,
        {},
        ['0 /start bash -p -i -c git push', '1 /start git push'],
      ],
      // bash: pro=/home/me/y|of=~/x (pair w2.json; p3.sh Q5)
      [
        'a login bash that exec -a names sh, in POSIX mode after its startup files',
        'bash',
        `exec -a sh bash -l -c 'echo of=~/x'`,
        { '/home/me/.profile': 'echo pro=~/y\n' },
        [
          '0 /start bash -l -c echo of=~/x',
          '1 /start echo etc-profile',
          '1 /start echo pro=/home/me/y',
          '1 /start echo of=~/x',
        ],
      ],
      [
        'a bash that env names sh with an -a from a variable, in POSIX mode',
        'bash',
        `x=-a; env "$x" sh bash -c 'echo of=~/x'`,
        {},
        ['0 /start bash -c echo of=~/x', '1 /start echo of=~/x'],
      ],
      // bash: script|privileged on (p2.sh P7)
      [
        'a bash whose SHELLOPTS names privileged, which reads no BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh env SHELLOPTS=privileged bash -c 'git push'`,
        {},
        ['0 /start bash -c git push', '1 /start git push'],
      ],
      // bash: noG, without SHELLOPTS G=1 (p3.sh Q1c: lastpipe off)
      [
        'a bash whose SHELLOPTS names privileged, which ignores BASHOPTS',
        'bash',
        `env SHELLOPTS=privileged BASHOPTS=lastpipe bash -c 'true | export G=1; git push'`,
        {},
        [
          '0 /start bash -c true | export G=1; git push',
          '1 /start true',
          '1 /start git push',
        ],
      ],
      [
        'a bash whose BASHOPTS names lastpipe',
        'bash',
        `env BASHOPTS=lastpipe bash -c 'true | export G=1; git push'`,
        {},
        [
          '0 /start bash -c true | export G=1; git push',
          '1 /start true',
          '1 /start git push G=1',
        ],
      ],
      // bash: /start after cd's error (pair w2.json)
      [
        'a bash -p, which ignores the errexit SHELLOPTS names',
        'bash',
        `env SHELLOPTS=errexit bash -p -c 'cd /nope; git push'`,
        {},
        [
          '0 /start bash -p -c cd /nope; git push',
          '1 /start cd /nope',
          '1 null git push',
        ],
      ],
      // zsh: sh, no ZSHENV (p3.sh Q3)
      [
        'a zsh that exec -a names sh, which emulates sh',
        'bash',
        `exec -a sh zsh -c 'git push'`,
        {},
        [
          '0 /start zsh -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      // zsh: ZSHENV|zsh (p3.sh Q3d)
      [
        'a zsh that exec -a names foo, which reads ~/.zshenv',
        'bash',
        `exec -a foo zsh -c 'git push'`,
        {},
        ['0 /start zsh -c git push', '1 /start git fetch', '1 /start git push'],
      ],
      // bash named bash: /a, dash: none
      [
        'an sh that exec -a names bash, which may be bash that reads BASH_ENV',
        'bash',
        `BASH_ENV=/start/env.sh exec -a bash sh -c 'git push'`,
        {},
        ['0 /start sh -c git push', 'unwalked unknown-text', '1 null git push'],
      ],
      // dash: ENVFILE|script, sh as bash: script (p3.sh Q2b, Q2c)
      [
        'an sh -i whose SHELLOPTS names privileged, which dash ignores',
        'bash',
        `ENV=/start/env.sh env SHELLOPTS=privileged sh -i -c 'git push'`,
        {},
        [
          '0 /start sh -i -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
      // bash --posix: no after (review real1.out)
      [
        'a failing builtin . in POSIX mode, which ends the shell',
        'bash',
        'set -o posix; builtin . ./missing.sh; git push',
        {},
        ['0 /start set -o posix', '0 /start . ./missing.sh'],
      ],
      [
        'a failing command . in POSIX mode, which goes on',
        'bash',
        'set -o posix; command . ./missing.sh; git push',
        {},
        [
          '0 /start set -o posix',
          '0 /start . ./missing.sh',
          '0 /start git push',
        ],
      ],
      [
        'a failing zsh ., which goes on',
        'zsh',
        '. ./missing.sh; git push',
        {},
        ['0 /start . ./missing.sh', '0 /start git push'],
      ],
      [
        "a nested zsh whose build may read Homebrew's zshenv, the only one there",
        'bash',
        `zsh -c 'git push'`,
        { '/etc/zshenv': null, '/opt/homebrew/etc/zshenv': 'git pull\n' },
        [
          '0 /start zsh -c git push',
          '1 /start git pull',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      [
        'a nested zsh with /etc/zshenv and /usr/local/etc/zshenv there',
        'bash',
        `zsh -c 'git push'`,
        { '/usr/local/etc/zshenv': 'git pull\n' },
        ['0 /start zsh -c git push', '1 null git push'],
      ],
      [
        'a nested zsh with an /etc/zshenv it cannot read and /etc/zsh/zshenv there',
        'bash',
        `zsh -c 'git push'`,
        { '/etc/zshenv': { code: 'EACCES' }, '/etc/zsh/zshenv': 'git pull\n' },
        ['0 /start zsh -c git push', '1 null git push'],
      ],
      [
        'a nested zsh whose only global zshenv it cannot read',
        'bash',
        `zsh -c 'git push'`,
        { '/etc/zshenv': { code: 'EACCES' } },
        ['0 /start zsh -c git push', '1 /start git fetch', '1 /start git push'],
      ],
      // bash: push G=1 where the function is declared, the error alone where not (probe p5.out)
      [
        'a source that a function of its name may shadow, which passes only where the function runs',
        'bash',
        'if c; then source() { export G=1; }; fi; source ./missing.sh && git push',
        {},
        ['0 /start c', '0 /start source ./missing.sh', '0 /start git push G=1'],
      ],
      // bash --posix -i: D=/tmp at exit, so the shell went on past the . (probe p5.out)
      [
        'an interactive bash in POSIX mode, whose exit trap runs after the line that follows a failing .',
        'bash',
        `bash --posix -i -c 'trap "git -C \\$D fetch" EXIT; . ./missing.sh; D=/tmp'`,
        {},
        [
          '0 /start bash --posix -i -c trap "git -C \\$D fetch" EXIT; . ./missing.sh; D=/tmp',
          '1 /start trap git -C $D fetch EXIT',
          '1 /start . ./missing.sh',
          '1 /start git -C /tmp fetch',
        ],
      ],
      // bash: home-rc|script (probe p4.out)
      [
        'an interactive bash whose --rcfile starts with ~',
        'bash',
        `bash --rcfile '~/rc' -i -c 'git push'`,
        { '/home/me/rc': 'git fetch\n' },
        [
          '0 /start bash --rcfile ~/rc -i -c git push',
          '1 /start git fetch',
          '1 /start git push',
        ],
      ],
      [
        'a nested zsh whose --emulate mode the walk does not know, which may read the zshenv files',
        'bash',
        `zsh --emulate "$m" -c 'git push'`,
        { '/etc/zshenv': 'git pull\n' },
        [
          '0 /start zsh --emulate $m -c git push',
          'unwalked unknown-text',
          '1 null git push',
        ],
      ],
    ] as const,
    ([shape, variant, text, files, expected]) =>
      test(`walks ${shape}`, async () => {
        // Act
        const items = await walked(text, variant, files);

        // Assert
        assert.deepEqual(items, expected);
      }),
  );

  test('a reader error whose code says nothing of the file propagates from the walk', async () => {
    // Arrange
    const text = '. ./a.sh';

    // Act
    const walk = () =>
      walked(text, 'bash', { '/start/a.sh': { code: 'EMFILE' } });

    // Assert
    await assert.rejects(walk, { code: 'EMFILE' });
  });

  test('a file each pass of a loop sources is parsed once in a walk', async () => {
    // Arrange
    let parses = 0;
    class CountingParser extends ShellParser {
      override parse(text: string, variant: ShellVariant) {
        parses += 1;
        return super.parse(text, variant);
      }
    }
    const line = new CountingParser(SH_SYNTAX).parse(
      'while true; do . /start/count.sh; done',
      'bash',
    );

    // Act
    await Array.fromAsync(
      line.walk({ ...START, read: reader((path) => FILES.get(path)) }),
    );

    // Assert
    assert.equal(parses, 2);
  });

  test('a file whose text changed between two reads is walked as each read gives it', async () => {
    // Arrange
    const texts = ['G=1\n', 'git push\n'];
    const line = new ShellParser(SH_SYNTAX).parse(
      '. /start/v.sh; . /start/v.sh',
      'bash',
    );

    // Act
    const programs = (
      await Array.fromAsync(
        line.walk({ ...START, read: reader(() => texts.shift()) }),
      )
    )
      .flatMap((item) => (item.kind === 'program' ? [item.program] : []))
      .map(wordText);

    // Assert
    assert.deepEqual(programs, ['.', '.', 'git']);
  });

  test('a reader that throws propagates its error from the walk', async () => {
    // Arrange
    const failure = new Error('host failure');
    const line = new ShellParser(SH_SYNTAX).parse('. ./a.sh', 'bash');

    // Act
    const walk = () =>
      Array.fromAsync(
        line.walk({
          ...START,
          read: () => {
            throw failure;
          },
        }),
      );

    // Assert
    await assert.rejects(walk, failure);
  });
});
