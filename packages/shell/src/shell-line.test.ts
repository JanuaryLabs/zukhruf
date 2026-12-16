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
  type ProgramCommand,
  ShellParser,
  ShellSyntaxError,
  type ShellVariant,
  type Start,
  type Word,
} from './index.ts';

// sh-syntax's main.wasm, compiled once: the test file is the host that loads it.
const SH_SYNTAX = await WebAssembly.compile(
  await readFile(fileURLToPath(import.meta.resolve('sh-syntax/main.wasm'))),
);

// A clean start environment.
const CLEAN = { variables: new Map(), rest: 'unset' } as const;

const START: Start = {
  cwd: '/start',
  home: '/home/me',
  environment: CLEAN,
};

// The values of an environment.
const UNKNOWN = { kind: 'unknown' } as const;
const MAYBE_UNSET = { kind: 'maybe-unset' } as const;
const setTo = (value: string) => ({ kind: 'set', value }) as const;

const wordText = (word: Word) =>
  word.kind === 'known' ? word.value : word.text;

// One line per simple command, in order: depth and variant, folder (or the remote
// machine), stdout, and the program word with its arguments.
function commands(
  text: string,
  start: Start = START,
  variant: ShellVariant = 'bash',
): string[] {
  const seen: string[] = [];
  for (const item of new ShellParser(SH_SYNTAX)
    .parse(text, variant)
    .walk(start)) {
    if (item.kind !== 'program' && item.kind !== 'unknown-program') continue;
    const place =
      item.place.kind === 'local' ? `${item.place.cwd}` : item.place.via;
    seen.push(
      `${item.depth}:${item.script.variant} ${place} ${item.stdout} ${[item.program, ...item.args].map(wordText).join(' ')}`,
    );
  }
  return seen;
}

function programs(text: string, start: Start = START): ProgramCommand[] {
  return new ShellParser(SH_SYNTAX)
    .parse(text, 'bash')
    .walk(start)
    .filter((item) => item.kind === 'program')
    .toArray();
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
      let parsed = false;
      try {
        at(depth, () => {
          parsed = true;
          shell.parse(deep, 'bash');
        });
      } catch (error) {
        // The stack ran out before the parse: no deeper start is left to try.
        if (!parsed) break;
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
    const later: unknown = JSON.parse(run.stdout.trim().split('\n').at(-1)!);
    assert.ok(Array.isArray(later) && later.length >= 100, run.output);
    assert.deepEqual(
      later.filter((result) => result !== 'File'),
      [],
    );
  });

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
      shell
        .parse('git push', 'bash')
        .walk(START)
        .filter((item) => item.kind === 'program')
        .map((item) => item.name)
        .toArray(),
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
  test('gives the commands of the README example, in run order', () => {
    // Arrange
    const line = new ShellParser(SH_SYNTAX).parse(
      `env FOO=1 timeout 5 git -C x commit -m "a b" && bash -c 'rm -rf y' | tee z; eval "git push"`,
      'bash',
    );
    const seen: unknown[] = [];

    // Act
    for (const reached of line.walk({
      cwd: '/work',
      home: '/home/me',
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
      test(`yields an unwalked script for ${shape}`, () => {
        // Act
        const items = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .toArray();

        // Assert
        const last = items.at(-1);
        assert.ok(last?.kind === 'unwalked');
        assert.deepEqual([last.reason, last.by.name], ['unknown-text', by]);
      }),
  );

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
      [
        'pnpm exec in shell mode of words it does not know',
        'pnpm exec -c "$x"',
        'unknown-text',
        'pnpm',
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
      [
        'ssh -F, whose config file may name a ProxyCommand',
        "ssh -F ./cfg host ''",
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
    ] as const,
    ([shape, text, reason, by]) =>
      test(`yields an unwalked script for ${shape}`, () => {
        // Act
        const items = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .toArray();

        // Assert
        const unwalked = items.filter((item) => item.kind === 'unwalked');
        assert.deepEqual(
          unwalked.map((item) => [item.reason, item.by.name]),
          [[reason, by]],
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
          '1:bash docker inherited git reset --hard',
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
      test(`the program word of ${shape} is the one bash runs`, () => {
        // Act
        const seen = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .filter(
            (item) =>
              item.kind === 'program' || item.kind === 'unknown-program',
          )
          .map((item) =>
            item.kind === 'unknown-program'
              ? `unknown ${[item.program, ...item.args].map(wordText).join(' ')}`
              : `${item.depth}:${item.script.variant} ${item.place.kind === 'local' ? item.place.cwd : item.place.via} ${item.stdout} ${[item.program, ...item.args].map(wordText).join(' ')}`,
          )
          .toArray();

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
      test(`${text} runs an empty script, one shell deeper`, () => {
        // Act
        const seen = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .map((item) =>
            item.kind === 'script'
              ? `${item.depth}:script ${JSON.stringify(item.text)}`
              : item.kind === 'program'
                ? `${item.depth}:program ${[item.program, ...item.args].map(wordText).join(' ')}`
                : item.kind,
          )
          .toArray();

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
        'an IFS set in zsh, which splits no unquoted value by default',
        'IFS=,; x="git,push"; $x',
        'zsh',
        [['unknown', '$x']],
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
      [
        'a call of a function that sets it',
        'x=git; f() { x=git; }; x=ls; f; $x push',
        'bash',
        [['f'], ['git', 'push']],
      ],
      [
        'a value with a blank in zsh, which splits no unquoted parameter by default',
        'x="git push"; $x',
        'zsh',
        [['unknown', '$x']],
      ],
      [
        'a value with no blank in zsh',
        'x=git; $x push',
        'zsh',
        [['git', 'push']],
      ],
      [
        'an IFS of the environment of a mksh, which was not probed',
        `env IFS=: ksh -c 'x=git; $x push'`,
        'bash',
        [
          ['ksh', '-c', 'x=git; $x push'],
          ['unknown', '$x'],
        ],
      ],
    ] as const,
    ([shape, text, variant, expected]) =>
      test(`the program word of a variable after ${shape} is the one the shell runs`, () => {
        // Act
        const seen = new ShellParser(SH_SYNTAX)
          .parse(text, variant)
          .walk(START)
          .filter(
            (item) =>
              item.kind === 'program' || item.kind === 'unknown-program',
          )
          .map((item) =>
            item.kind === 'unknown-program'
              ? ['unknown', item.program.text]
              : [item.program, ...item.args].map(wordText),
          )
          .toArray();

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('yields an unwalked script for a shell nested past depth 4, and not its command', () => {
    // Arrange
    const nest = (script: string) => `bash -c ${JSON.stringify(script)}`;
    const text = nest(nest(nest(nest(nest('git push')))));

    // Act
    const items = new ShellParser(SH_SYNTAX)
      .parse(text, 'bash')
      .walk(START)
      .toArray();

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

  test('yields an unwalked script for an eval nested past 4 evals', () => {
    // Arrange
    const text = `eval "eval \\"eval \\\\\\"eval \\\\\\\\\\\\\\"eval git\\\\\\\\\\\\\\"\\\\\\"\\""`;

    // Act
    const items = new ShellParser(SH_SYNTAX)
      .parse(text, 'bash')
      .walk(START)
      .toArray();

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

  test('throws ShellSyntaxError from the iterator at a nested script not in its variant', () => {
    // Arrange
    const iterator = new ShellParser(SH_SYNTAX)
      .parse(`ls && bash -c 'echo "x'`, 'bash')
      .walk(START);
    const before: string[] = [];

    // Act
    const walking = () => {
      for (const item of iterator) before.push(item.kind);
    };

    // Assert
    assert.throws(walking, (error) => {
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
      test(`throws ShellSyntaxError with the nested text and variant of ${shape}`, () => {
        // Act
        const walking = () =>
          new ShellParser(SH_SYNTAX).parse(text, 'bash').walk(START).toArray();

        // Assert
        assert.throws(walking, (error) => {
          assert.ok(error instanceof ShellSyntaxError);
          assert.deepEqual([error.text, error.variant], [nested, variant]);
          return true;
        });
      }),
  );

  test('break stops the walk before it parses a later nested script', () => {
    // Arrange
    const line = new ShellParser(SH_SYNTAX).parse(
      `ls; bash -c 'echo "x'`,
      'bash',
    );
    const seen: string[] = [];

    // Act
    for (const item of line.walk(START)) {
      if (item.kind !== 'program') continue;
      seen.push(item.name);
      break;
    }

    // Assert
    assert.deepEqual(seen, ['ls']);
  });

  test('a stopped walk can start again from the line', () => {
    // Arrange
    const line = new ShellParser(SH_SYNTAX).parse('ls; pwd', 'bash');
    for (const item of line.walk(START)) if (item.kind === 'program') break;

    // Act
    const names = line
      .walk(START)
      .filter((item) => item.kind === 'program')
      .map((item) => item.name)
      .toArray();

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
      test(`${text} runs ${name} behind its wrappers`, () => {
        // Act
        const [command] = programs(text);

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
      [
        'npm with an option before another subcommand',
        'npm --bogus install',
        'npm',
      ],
    ] as const,
    ([shape, text, name]) =>
      test(`${shape} is the program itself`, () => {
        // Act
        const [command] = programs(text);

        // Assert
        assert.deepEqual([command?.name, command?.wrappers], [name, []]);
      }),
  );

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
        'npm exec $x a',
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
        ['null tsc a', 'unwalked unknown-option'],
      ],
      [
        'npx with no command and a call from the environment',
        `NPM_CONFIG_CALL='git push' npx`,
        ['null npx', 'unwalked unknown-text'],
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
      test(`${shape} runs what npm 12 runs`, () => {
        // Act
        const items = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .toArray();

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'script'
              ? []
              : item.kind === 'unwalked'
                ? [`unwalked ${item.reason}`]
                : [
                    `${item.place.kind === 'local' ? item.place.cwd : item.place.via} ${[item.program, ...item.args].map(wordText).join(' ')}`,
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
      test(`${shape} runs its script in sh, one shell deeper`, () => {
        // Act
        const seen = commands(text).slice(1);

        // Assert
        assert.deepEqual(seen, [
          `1:posix ${cwd} inherited git push`,
          `1:posix ${cwd} inherited ls`,
        ]);
      }),
  );
});

suite('nested scripts', () => {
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
          '1:zsh null inherited set -o pipefail',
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
        [
          '0:bash /start inherited eval cd /c',
          '0:bash /start inherited cd /c',
          '0:bash /c inherited ls',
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
        'env -S, whose string env splits into its words',
        `env -S '-C /b git status'`,
        ['0:bash /b inherited git status'],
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
          '1:bash /a inherited ls',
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
          '1:bash /a inherited ls',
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
        'the -c script of a bash past an option word the walk does not know',
        `bash "$flags" -c 'git push'`,
        [
          `0:bash /start inherited bash $flags -c git push`,
          '1:bash /start inherited set -o $_',
          '1:bash /start inherited shopt -s $_',
          '1:bash /start inherited git push',
        ],
      ],
      [
        'the stdin script of an sh past an option word the walk does not know',
        `echo 'git push' | sh "$flags" x`,
        [
          '0:bash /start redirected echo git push',
          '0:bash /start inherited sh $flags x',
          '1:posix /start inherited set -o $_',
          '1:posix /start inherited shopt -s $_',
          '1:posix /start inherited git push',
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
          '0:bash /tmp inherited git push',
        ],
      ],
      [
        "a subshell's EXIT trap as the subshell exits, and not its parent's",
        `trap 'git push' EXIT; (trap ls EXIT; cd /usr); cd /var`,
        [
          '0:bash /start inherited trap git push EXIT',
          '0:bash /start inherited trap ls EXIT',
          '0:bash /start inherited cd /usr',
          '0:bash /usr inherited ls',
          '0:bash /start inherited cd /var',
          '0:bash /var inherited git push',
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
        'a program docker exec starts in a container',
        'docker exec c git push',
        [
          '0:bash /start inherited docker exec c git push',
          '1:bash docker inherited git push',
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
          '1:bash docker inherited git push',
        ],
      ],
      [
        'docker -H and its value',
        'docker -H tcp://h:2375 exec c git push',
        [
          '0:bash /start inherited docker -H tcp://h:2375 exec c git push',
          '1:bash docker inherited git push',
        ],
      ],
      [
        'docker --tlsverify=false and -D, switches that take =false',
        'docker --tlsverify=false -D run img git push',
        [
          '0:bash /start inherited docker --tlsverify=false -D run img git push',
          '1:bash docker inherited git push',
        ],
      ],
      [
        'docker --tlsverify, a switch that takes no next word',
        'docker --tlsverify run img git push',
        [
          '0:bash /start inherited docker --tlsverify run img git push',
          '1:bash docker inherited git push',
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
        "ssh's ProxyCommand after the host, which ssh reads again",
        `ssh host -o ProxyCommand='git proxy' ls`,
        [
          '0:bash /start inherited ssh host -o ProxyCommand=git proxy ls',
          '1:bash null inherited git proxy',
          '1:bash ssh inherited ls',
        ],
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
        "ssh's RemoteCommand, with no command words",
        `ssh -o RemoteCommand='git push' host`,
        [
          '0:bash /start inherited ssh -o RemoteCommand=git push host',
          '1:bash ssh inherited git push',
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
      [
        "ssh's ProxyCommand on this machine",
        `ssh -o ProxyCommand='rm -rf /tmp/x' host ls`,
        [
          '0:bash /start inherited ssh -o ProxyCommand=rm -rf /tmp/x host ls',
          '1:bash null inherited rm -rf /tmp/x',
          '1:bash ssh inherited ls',
        ],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`walk reads ${shape}`, () => {
        // Act
        const seen = commands(text);

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('walk reads the words of watch -x as the arguments of a command, which is repeated', () => {
    // Act
    const [, command] = programs(`watch -x git commit -m 'a b'`);

    // Assert
    assert.deepEqual(
      [command?.name, command?.args.map(wordText), command?.repeated],
      ['git', ['commit', '-m', 'a b'], true],
    );
  });

  test('walk reads the script watch runs through sh -c, and each of its commands is repeated', () => {
    // Act
    const seen = programs(`cd /w && watch -n 5 'npm view x | head -1'; ls`).map(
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
      ['bash --login', 'bash'],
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
      ['/bin/ksh', 'mksh'],
      ['mksh', 'mksh'],
    ] as const,
    ([shell, variant]) =>
      test(`walk reads the -c script of ${shell} -c as ${variant}`, () => {
        // Act
        const seen = commands(`${shell} -c 'cd /a && ls'`).slice(1);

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
      test(`walk yields the script of ${shape} before its commands`, () => {
        // Act
        const seen = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .filter((item) => item.kind === 'script')
          .map(
            (script) =>
              `${script.depth}:${script.variant} ${script.place.kind === 'local' ? script.place.cwd : script.place.via} ${script.text}`,
          )
          .toArray();

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test("a script's word gives the value the walk knew at the script's start", () => {
    // Arrange
    const [, nested] = new ShellParser(SH_SYNTAX)
      .parse(`export D=/x; bash -c 'echo "$D" "$U" ~'`, 'bash')
      .walk(START)
      .filter((item) => item.kind === 'script')
      .toArray();
    assert.ok(nested);
    const [stmt] = nested.stmts;
    assert.ok(stmt?.cmd?.type === 'CallExpr');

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
        'cd; ls',
        ['/start cd', '/home/me ls'],
      ],
      [
        'cd -, to the folder before',
        'cd /a; cd -; ls',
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
        'pushd /a; ls; cd /b; popd; ls',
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
          '/ pwd',
        ],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`the folder follows ${shape}`, () => {
        // Act
        const seen = programs(text).map(
          (command) =>
            `${command.place.kind === 'local' ? command.place.cwd : 'remote'} ${command.name}`,
        );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('with no home a cd with no operand leaves the folder unknown and ~ is an unknown word', () => {
    // Arrange
    const start: Start = { cwd: '/start', home: null, environment: CLEAN };

    // Act
    const [cd, ls, cat] = programs('cd; ls; cat ~/.rc', start);

    // Assert
    assert.deepEqual(
      [
        cd?.place.kind === 'local' && cd.place.cwd,
        ls?.place.kind === 'local' && ls.place.cwd,
        cat?.args[0]?.kind,
      ],
      ['/start', null, 'unknown'],
    );
  });

  test('a command in a nested shell of ssh or docker has no folder or environment', () => {
    // Act
    const places = programs(`ssh h ls; docker exec c sh -c 'pwd'`).map(
      (command) => command.place,
    );

    // Assert
    assert.deepEqual(places.slice(1, 2), [{ kind: 'remote', via: 'ssh' }]);
    assert.deepEqual(places.at(-1), { kind: 'remote', via: 'docker' });
  });
});

suite('environment', () => {
  void test.each(
    [
      [
        'the start environment',
        'git push',
        [
          ['HOME', setTo('/h')],
          ['TOKEN', UNKNOWN],
        ],
        { HOME: setTo('/h'), TOKEN: UNKNOWN },
        'unset',
      ],
      [
        'an export before the command',
        'export A=1; git push',
        [],
        { A: setTo('1') },
        'unset',
      ],
      ['a variable that is not exported', 'A=1; git push', [], {}, 'unset'],
      [
        'the prefix assignments of the command',
        'A=1 B="$X" git push',
        [],
        { A: setTo('1'), B: UNKNOWN },
        'unset',
      ],
      [
        'an env wrapper that sets a variable',
        'env C=3 git push',
        [],
        { C: setTo('3') },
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
        { B: setTo('2') },
        'unset',
      ],
      [
        'env --unset=, which drops a variable',
        'export A=1 B=2; env --unset=A git push',
        [],
        { B: setTo('2') },
        'unset',
      ],
      [
        'sudo VAR=value, which sets a variable',
        'sudo A=1 git push',
        [],
        { A: setTo('1') },
        'unknown',
      ],
      [
        'sudo, whose policy decides the environment',
        'export FOO=1; sudo git push',
        [],
        { FOO: UNKNOWN },
        'unknown',
      ],
      [
        'su, which sets the variables of the user',
        `export FOO=1; su root -c 'git push'`,
        [],
        { FOO: MAYBE_UNSET, IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'env -u of a name the walk does not know',
        'export FOO=1; env -u "$x" git push',
        [],
        { FOO: MAYBE_UNSET },
        'unset',
      ],
      [
        'stdbuf -o, which preloads its library',
        'stdbuf -oL git push',
        [],
        {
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
        { A: UNKNOWN },
        'unknown',
      ],
      [
        'unset, which ends an export',
        'export A=1; unset A; git push',
        [],
        {},
        'unset',
      ],
      [
        'an export in a branch that may not run, as maybe unset',
        'true || export A=1; git push',
        [],
        { A: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export in the first part of &&',
        'export A=1 && git push',
        [],
        { A: setTo('1') },
        'unset',
      ],
      [
        'an unset in a branch that may not run, as maybe unset',
        'export A=1; if a; then unset A; fi; git push',
        [],
        { A: MAYBE_UNSET },
        'unset',
      ],
      [
        'a variable that one path sets and every path exports, as maybe unset',
        'if a; then A=1; fi; export A; git push',
        [],
        { A: MAYBE_UNSET },
        'unset',
      ],
      [
        'an if and an else that export two values, as unknown',
        'if a; then export A=1; else export A=2; fi; git push',
        [],
        { A: UNKNOWN },
        'unset',
      ],
      [
        'set -a on one path, as maybe unset',
        'if a; then set -a; fi; B=2; git push',
        [],
        { B: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export of a name the walk does not know, as maybe unset',
        'B=1; export "$n"; git push',
        [],
        { IFS: MAYBE_UNSET, B: MAYBE_UNSET },
        'unknown',
      ],
      [
        'an export before an eval of a text the walk does not know, as maybe unset',
        'export A=1; eval "$x"; git push',
        [],
        { IFS: MAYBE_UNSET, A: MAYBE_UNSET },
        'unknown',
      ],
      [
        'an export after an eval of a text the walk does not know, which may unset the variable, as maybe unset',
        'export A=1; eval "$x"; export A; git push',
        [],
        { IFS: MAYBE_UNSET, A: MAYBE_UNSET },
        'unknown',
      ],
      [
        'an exported function, as an unknown BASH_FUNC_NAME%%',
        'f(){ :; }; export -f f; git push',
        [],
        { 'BASH_FUNC_f%%': UNKNOWN },
        'unset',
      ],
      [
        'a function exported in a branch that may not run, as maybe unset',
        'f(){ :; }; if a; then export -f f; fi; git push',
        [],
        { 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'a variable a function exports after a local of a name the walk does not know, as unknown',
        'f(){ local "$n"; export X=2; }; export X=1; f; git push',
        [],
        { X: UNKNOWN },
        'unset',
      ],
      [
        'a variable a function sets and exports after a local of a name the walk does not know, as maybe unset',
        'f(){ local "$n"; X=5; export X; }; f; git push',
        [],
        { X: MAYBE_UNSET },
        'unset',
      ],
      [
        'a variable every path exports that a function sets after a local of a name the walk does not know, as maybe unset',
        'export X; f(){ local "$n"; X=5; }; f; git push',
        [],
        { X: MAYBE_UNSET },
        'unset',
      ],
      [
        'an unset of a name the walk does not know, as maybe unset',
        'export A=1; unset "$n"; git push',
        [],
        { A: MAYBE_UNSET },
        'unset',
      ],
      [
        'an exported function that a branch may unset, as maybe unset',
        'f(){ :; }; export -f f; if a; then unset f; fi; git push',
        [],
        { 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'export -f of a name the walk does not know, as maybe unset',
        'f(){ :; }; export -f "$n"; git push',
        [],
        { 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'a maybe-unset variable in a nested shell, as maybe unset',
        "if a; then export A=1; fi; bash -c 'git push'",
        [],
        { A: MAYBE_UNSET },
        'unset',
      ],
      [
        'a maybe-unset variable of the start in a nested shell, as maybe unset',
        "bash -c 'git push'",
        [['A', MAYBE_UNSET]],
        { A: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export of a name the walk does not know, as an unknown rest',
        'export "$n"; git push',
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'declare -x of a name the walk does not know, as an unknown rest',
        'declare -x "$n"; git push',
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'local -x of a name the walk does not know, as an unknown rest',
        'f(){ local -x "$n"; git push; }; f',
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'a write to a name the walk does not know under set -a, as an unknown rest',
        'H=1; set -a; read "$n" <<< /x; git push',
        [],
        { IFS: MAYBE_UNSET, H: MAYBE_UNSET },
        'unknown',
      ],
      [
        'the unknown rest of the shell that starts a nested shell',
        `export "$n"; bash -c 'git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'a write to a maybe-unset variable of the start, as maybe unset',
        'G=2; git push',
        [['G', MAYBE_UNSET]],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'a write in a nested shell to a variable its shell may export, as maybe unset',
        `[ -n "$A" ] && export G=1; bash -c 'G=/x; git push'`,
        [],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export with no value before a write to a name the walk does not know, as maybe unset',
        'export G; read "$n" <<< /x; git push',
        [],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export with no value after a write to a name the walk does not know, as maybe unset',
        'read "$n" <<< /x; export G; git push',
        [],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'local -x with a value',
        'f(){ local -x G=2; git push; }; f',
        [],
        { G: setTo('2') },
        'unset',
      ],
      [
        'local -x with no value before a write',
        'f(){ local -x G; G=3; git push; }; f',
        [],
        { G: setTo('3') },
        'unset',
      ],
      [
        "the caller's export past an unset local",
        'export G=1; f(){ local G=2; unset G; git push; }; f',
        [],
        { G: setTo('1') },
        'unset',
      ],
      [
        "the caller's export past a local export -n takes back",
        'export G=1; f(){ local G=2; export -n G; git push; }; f',
        [],
        { G: setTo('1') },
        'unset',
      ],
      [
        "the caller's export past a local +x",
        'export G=1; f(){ local +x G=2; git push; }; f',
        [],
        { G: setTo('1') },
        'unset',
      ],
      [
        "the export of the caller's local past an unset local of a call in a call",
        'export G=1; g(){ local G=3; unset G; git push; }; f(){ local G=2; g; }; f',
        [],
        { G: setTo('2') },
        'unset',
      ],
      [
        'declare -gx under a local of the name, after the call',
        'f(){ local G=2; declare -gx G=3; }; f; git push',
        [],
        { G: setTo('3') },
        'unset',
      ],
      [
        'declare -g under a local of the name, exported after the call',
        'f(){ local G=2; declare -g G=3; }; f; export G; git push',
        [],
        { G: setTo('3') },
        'unset',
      ],
      [
        "declare -gx in a call under the caller's local of the name",
        'g(){ declare -gx G=3; }; f(){ local G=2; g; git push; }; f',
        [],
        { G: setTo('3') },
        'unset',
      ],
      [
        'bash -a, which exports each variable, and the variables bash sets as it starts',
        `bash -a -c 'G=1; git push'`,
        [],
        { G: setTo('1') },
        'unknown',
      ],
      ['sh -a', `sh -a -c 'G=1; git push'`, [], { G: setTo('1') }, 'unknown'],
      [
        'bash -o allexport',
        `bash -o allexport -c 'G=1; git push'`,
        [],
        { G: setTo('1') },
        'unknown',
      ],
      [
        'an export in the last command of a pipe under shopt -s lastpipe',
        'shopt -s lastpipe; echo piped | export G=1; git push',
        [],
        { G: setTo('1') },
        'unset',
      ],
      [
        'an export in the last command of a pipe where shopt -s lastpipe may hold, as maybe unset',
        '[ -n "$A" ] && shopt -s lastpipe; echo piped | export G=1; git push',
        [],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export in the last command of a pipe of bash -O lastpipe',
        `bash -O lastpipe -c 'echo x | export G=1; git push'`,
        [],
        { G: setTo('1') },
        'unset',
      ],
      [
        'a write under shopt -so allexport',
        'shopt -so allexport; G=1; git push',
        [],
        { G: setTo('1') },
        'unset',
      ],
      [
        'a function two paths declare with two bodies, exported, as unknown',
        'f(){ :; }; [ -n "$A" ] && f(){ echo; }; export -f f; git push',
        [],
        { 'BASH_FUNC_f%%': UNKNOWN },
        'unset',
      ],
      [
        'an export of a name the walk does not know on the failing path of ||, as an unknown rest',
        '[ -n "$A" ] || export "$n"; git push',
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        "the caller's export past export -n after a local of a name the walk does not know, as maybe unset",
        'export G=1; f(){ local "$n"; export -n G; git push; }; f',
        [],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'declare -gx under the locals of two calls, which writes the global variable',
        'f(){ local G=1; g; }; g(){ local G=2; declare -gx G=3; }; f; git push',
        [],
        { G: setTo('3') },
        'unset',
      ],
      [
        'declare -gx of a name the walk does not know under a local, as maybe unset',
        'export G=1; f(){ local G=2; declare -gx "$n"; }; f; git push',
        [],
        { IFS: MAYBE_UNSET, G: MAYBE_UNSET },
        'unknown',
      ],
      [
        'a function exported after an eval of a text the walk does not know, which may unset it, as maybe unset',
        'f(){ :; }; eval "$x"; export -f f; git push',
        [],
        { IFS: MAYBE_UNSET, 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unknown',
      ],
      [
        'a function two paths declare with two bodies and a branch may unset, exported, as maybe unset',
        'f(){ :; }; [ -n "$A" ] && f(){ echo; }; [ -n "$B" ] && unset f; export -f f; git push',
        [],
        { 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'export -f of a maybe-unset function of the start, as maybe unset',
        'export -f f; git push',
        [['BASH_FUNC_f%%', MAYBE_UNSET]],
        { 'BASH_FUNC_f%%': MAYBE_UNSET },
        'unset',
      ],
      [
        'an IFS of the start, with the default value',
        'git push',
        [['IFS', setTo(':')]],
        { IFS: setTo(' \t\n') },
        'unset',
      ],
      [
        'the IFS zsh passes on as its environment gave it',
        `env IFS=: zsh -c 'IFS=q; unset IFS; git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'the IFS of a zsh that exported IFS and took the export back, as maybe unset',
        `env IFS=: zsh -c 'export IFS=q; typeset +x IFS; git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'the IFS of a zsh that exports IFS, as maybe unset',
        `env IFS=: zsh -c 'export IFS=q; git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'the IFS of a zsh where one path took an export of IFS back, as maybe unset',
        `env IFS=: zsh -c 'if [ -n "$A" ]; then :; else export IFS=q; typeset +x IFS; fi; git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'the IFS a mksh passes on, which was not probed, as maybe unset',
        `env IFS=: ksh -c 'git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unset',
      ],
      [
        'the IFS of a zsh whose function exported a local IFS, as maybe unset',
        `env IFS=: zsh -c 'f() { local IFS=q; export IFS; }; f; git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'the default IFS of an export of IFS from a clean start',
        'export IFS; git push',
        [],
        { IFS: setTo(' \t\n') },
        'unset',
      ],
      [
        'no IFS after an unset IFS is exported',
        'unset IFS; export IFS; git push',
        [],
        {},
        'unset',
      ],
      [
        'the default IFS of an export of IFS in a zsh of a clean start',
        `env -i zsh -c 'export IFS; git push'`,
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
      [
        'a write in bash -o of an option name the walk does not know, as maybe unset',
        `bash -o "$o" -c 'G=1; git push'`,
        [],
        { G: MAYBE_UNSET },
        'unknown',
      ],
      [
        'an export in the last command of a pipe of bash -O of an option name the walk does not know, as maybe unset',
        `bash -O "$o" -c 'echo x | export G=1; git push'`,
        [],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'an export of a maybe-unset variable of the start that one branch writes, as maybe unset',
        'if a; then G=1; fi; export G; git push',
        [['G', MAYBE_UNSET]],
        { G: MAYBE_UNSET },
        'unset',
      ],
      [
        'no unset variable for an export of a name the walk does not know',
        'export A=1; unset A; export "$n"; git push',
        [],
        { IFS: MAYBE_UNSET },
        'unknown',
      ],
    ] as const,
    ([shape, text, start, expected, rest]) =>
      test(`the environment of a command holds ${shape}`, () => {
        // Act
        const command = programs(text, {
          cwd: '/start',
          home: '/home/me',
          environment: {
            variables: new Map<string, EnvironmentValue>(start),
            rest: 'unset',
          },
        }).at(-1);

        // Assert
        assert.ok(command?.place.kind === 'local');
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
      test(`a start whose rest is unknown gives ${shape} the rest ${rest}`, () => {
        // Act
        const command = programs(text, {
          cwd: '/start',
          home: '/home/me',
          environment: { variables: new Map(), rest: 'unknown' },
        }).at(-1);

        // Assert
        assert.ok(command?.place.kind === 'local');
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
        [
          ['unknown-text', 'bash'],
          ['unknown-text', 'git'],
        ],
      ],
      [
        'a nested bash fed its script under a BASH_ENV that may be set',
        `[ -n "$A" ] && export BASH_ENV=/env.sh; echo 'git push' | bash`,
        [],
        'unset',
        [
          ['unknown-text', 'bash'],
          ['unknown-text', 'git'],
        ],
      ],
      [
        'a nested bash under an unknown rest, which may hold a BASH_ENV',
        `export "$n"; bash -c 'git push'`,
        [],
        'unset',
        [
          ['unknown-text', 'bash'],
          ['unknown-text', 'git'],
        ],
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
        'a bash whose option word the walk does not know, which may be -x before -c',
        `bash "$flags" -c 'git push'`,
        [],
        'unset',
        [['unknown-option', 'bash']],
      ],
      [
        'an sh whose option word the walk does not know, which may be -s before its stdin',
        `echo 'git push' | sh "$flags" x`,
        [],
        'unset',
        [['unknown-option', 'sh']],
      ],
      [
        'a bash whose -c word the walk does not know',
        `bash -c "$x" 'git push'`,
        [],
        'unset',
        [['unknown-text', 'bash']],
      ],
      [
        'a docker exec sh whose option word the walk does not know',
        `docker exec box sh "$flags" -c 'git push'`,
        [],
        'unset',
        [
          ['unknown-option', 'docker'],
          ['unknown-text', 'shopt'],
          ['unknown-text', 'git'],
        ],
      ],
      [
        'a nested zsh, which reads /etc/zshenv',
        `zsh -c 'git push'`,
        [],
        'unset',
        [
          ['unknown-text', 'zsh'],
          ['unknown-text', 'git'],
        ],
      ],
      [
        'a nested zsh -f, which still reads /etc/zshenv',
        `zsh -f -c 'git push'`,
        [],
        'unset',
        [
          ['unknown-text', 'zsh'],
          ['unknown-text', 'git'],
        ],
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
          ['unknown-text', 'set'],
          ['unknown-text', 'git'],
        ],
      ],
      [
        "ssh's ProxyCommand, which runs through the user's $SHELL",
        `ssh -o 'ProxyCommand=nc %h %p' host ''`,
        [],
        'unset',
        [
          ['unknown-text', 'ssh'],
          ['unknown-text', 'nc'],
        ],
      ],
      [
        "su's words after the user, which go to the user's login shell",
        `su root -- -c 'git push'`,
        [],
        'unset',
        [
          ['unknown-text', 'su'],
          ['unknown-text', 'git'],
        ],
      ],
      [
        'a nested sh under an unknown rest, which may give any function',
        `export "$n"; sh -c 'git push'`,
        [],
        'unset',
        [['unknown-text', 'git']],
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
        [
          ['unknown-text', 'zsh'],
          ['unknown-text', 'git'],
        ],
      ],
      [
        'a command of a start whose rest is unknown',
        'git push',
        [],
        'unknown',
        [['unknown-text', 'git']],
      ],
      [
        'su -c, whose user may start with any environment',
        `su root -c 'git push && ls'`,
        [],
        'unset',
        [
          ['unknown-text', 'su'],
          ['unknown-text', 'git'],
          ['unknown-text', 'ls'],
        ],
      ],
    ] as const,
    ([shape, text, variables, rest, expected]) =>
      test(`yields the unwalked scripts of ${shape}`, () => {
        // Act
        const items = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk({
            cwd: '/start',
            home: '/home/me',
            environment: {
              variables: new Map<string, EnvironmentValue>(variables),
              rest,
            },
          })
          .toArray();

        // Assert
        assert.deepEqual(
          items.flatMap((item) =>
            item.kind === 'unwalked' ? [[item.reason, item.by.name]] : [],
          ),
          expected,
        );
      }),
  );

  test('read splits as the default IFS does under an IFS of the start', () => {
    // Act
    const command = programs('read -r x <<< git; $x push', {
      cwd: '/start',
      home: '/home/me',
      environment: { variables: new Map([['IFS', setTo(':')]]), rest: 'unset' },
    }).at(-1);

    // Assert
    assert.deepEqual(
      [command?.name, command?.args.map(wordText)],
      ['git', ['push']],
    );
  });

  test('declare -g after a local of a name the walk does not know leaves the variable in the call unknown', () => {
    // Act
    const command = new ShellParser(SH_SYNTAX)
      .parse('f(){ local "$n"; declare -g G=git; $G push; }; f', 'bash')
      .walk(START)
      .toArray()
      .at(-1);

    // Assert
    assert.equal(command?.kind, 'unknown-program');
  });

  test('a nested shell starts with the environment its command starts with', () => {
    // Act
    const command = programs(`export A=1; env B=2 bash -c 'git push'`).at(-1);

    // Assert
    assert.ok(command?.place.kind === 'local');
    assert.deepEqual(Object.fromEntries(command.place.environment.variables), {
      A: setTo('1'),
      B: setTo('2'),
    });
  });

  test('the variables of a place hold the shell variables, exported or not', () => {
    // Act
    const command = programs('export A=1; B=2; git push').at(-1);

    // Assert
    assert.ok(command?.place.kind === 'local');
    assert.deepEqual(Object.fromEntries(command.place.variables), {
      IFS: ' \t\n',
      A: '1',
      B: '2',
    });
  });

  test('the assignments of a command are its own prefix', () => {
    // Act
    const [command] = programs('A=1 B= C="$X" git push');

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
      test(`a command with ${shape} is an unknown program`, () => {
        // Act
        const commands = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .filter((item) => item.kind === 'unknown-program')
          .toArray();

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

  test('a known word gives its value and its text after quote removal', () => {
    // Arrange
    const start: Start = {
      cwd: '/start',
      home: '/home/me',
      environment: { variables: new Map([['T', setTo('tok')]]), rest: 'unset' },
    };

    // Act
    const [command] = programs(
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

  test("the ANSI-C escapes of $'…' are decoded as bash does", () => {
    // Act
    const [command] = programs(
      String.raw`echo $'\x41\101é\U0001F600[\e\c[\a\v\'\"\?\\\z]' $'a\0b'`,
    );

    // Assert
    assert.deepEqual(command?.args.map(wordText), [
      'AAé😀[\x1b\x1b\x07\v\'"?\\\\z]',
      'a',
    ]);
  });

  test('a word after non-ASCII text is cut from its UTF-8 bytes', () => {
    // Act
    const seen = commands('echo "é — ✓" && grep "$X" ü.txt');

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
      test(`stdout is redirected for ${shape}`, () => {
        // Act
        const seen = programs(text).map(
          (command) => `${command.stdout} ${command.name}`,
        );

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('the redirections of a command give their fd, operator and target', () => {
    // Act
    const [command] = programs('git log 2>&1 >> out.txt < "$IN" &> all');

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
      test(`stdin gives the text of ${shape}`, () => {
        // Act
        const [command] = programs(text);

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
      test(`the path of each command shows ${shape}`, () => {
        // Act
        const seen = programs(text).map((command) => {
          const last = command.path.at(-1);
          assert.equal(
            last?.kind === 'list'
              ? last.list[last.index]
              : last?.cmd[last.side],
            command.stmt,
          );
          const frames = command.path.map((frame) =>
            frame.kind === 'list'
              ? `;${frame.index}/${frame.list.length}${frame.list[frame.index]!.background ? '&' : ''}`
              : `${OPERATORS.get(frame.cmd.op)}${frame.side}`,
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
      test(`the substitution of each command shows ${shape}`, () => {
        // Arrange
        const source = Buffer.from(text);

        // Act
        const seen = programs(text).map((command) => {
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

  test('a command keeps its path after the walk moves on', () => {
    // Act
    const paths = programs('a; b && c').map((command) =>
      command.path.map((frame) => frame.kind),
    );

    // Assert
    assert.deepEqual(paths, [['list'], ['list', 'binary'], ['list', 'binary']]);
  });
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
      test(`${shape} runs the list after the declaration`, () => {
        // Act
        const got = commands(text);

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
          '0:bash /usr inherited test -n $A',
          '0:bash /usr inherited cd /var',
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a cd to the same folder in an if and its else',
        'if test -n "$A"; then cd /usr; else cd /usr; fi; git push',
        [
          '0:bash /start inherited test -n $A',
          '0:bash /start inherited cd /usr',
          '0:bash /start inherited cd /usr',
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
          '0:bash /usr inherited exit',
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
          '0:bash null inherited git push',
        ],
        {},
      ],
      [
        'a cd that may fail as the test of an until',
        'until cd nowhere; do git push; break; done',
        [
          '0:bash /start inherited cd nowhere',
          '0:bash null inherited git push',
          '0:bash null inherited break',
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
        [
          '0:bash /start inherited cd sub',
          '0:bash /start/sub inherited git push',
        ],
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
        'an exit that enable gives back after enable -n',
        'enable -n exit; enable exit; exit; git push',
        [
          '0:bash /start inherited enable -n exit',
          '0:bash /start inherited enable exit',
          '0:bash /start inherited exit',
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
        'a declare -g in a function, which writes the caller',
        'x=ls; f(){ declare -g x=git; }; f; $x push',
        ['0:bash /start inherited f', '0:bash /start inherited git push'],
        {},
      ],
      [
        'a local of an integer, which has no integer attribute in the call',
        'declare -i n; f(){ local n=" 5"; cd "d$n"; git push; }; f',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited cd d 5',
          '0:bash /start/d 5 inherited git push',
        ],
        {},
      ],
      [
        'a local that hid an integer, which has it again after the return',
        'declare -i n; f(){ local n=" 5"; }; f; n=" 5"; cd "d$n"; git push',
        [
          '0:bash /start inherited f',
          '0:bash /start inherited cd d5',
          '0:bash /start/d5 inherited git push',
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
          '0:bash /tmp inherited git push',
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
        () => {
          // Act
          const seen = new ShellParser(SH_SYNTAX)
            .parse(text, 'bash')
            .walk(START)
            .filter(
              (item) =>
                item.kind === 'program' || item.kind === 'unknown-program',
            )
            .map((item) =>
              item.kind === 'unknown-program'
                ? `unknown ${[item.program, ...item.args].map(wordText).join(' ')}`
                : `${item.depth}:${item.script.variant} ${item.place.kind === 'local' ? item.place.cwd : item.place.via} ${item.stdout} ${[item.program, ...item.args].map(wordText).join(' ')}`,
            )
            .toArray();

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
        'f(){ git push; }; cd /usr; f',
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
        ['0:bash /usr inherited git push'],
      ],
    ] as const,
    ([shape, text, expected]) =>
      test(`a function call runs its commands with ${shape}`, () => {
        // Act
        const seen = commands(text).filter((line) => line.endsWith(' push'));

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
      test(`the environment after ${shape} holds what bash may export`, () => {
        // Act
        const [, command] = programs(text);

        // Assert
        assert.ok(command?.place.kind === 'local');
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
        'mksh, which finds the special builtin eval before a function',
        "eval(){ :; }; eval 'cd /tmp'; git push",
        'mksh',
        [
          '0:mksh /start inherited eval cd /tmp',
          '0:mksh /start inherited cd /tmp',
          '0:mksh /tmp inherited git push',
        ],
      ],
      [
        'mksh, which finds the special builtin set before a function',
        'set(){ git push; }; set -e',
        'mksh',
        ['0:mksh /start inherited set -e'],
      ],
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
      test(`the commands of ${shape} are the ones it runs`, () => {
        // Act
        const seen = commands(text, START, variant);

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
      test(`the items after ${shape} are the ones bash may run`, () => {
        // Act
        const seen = new ShellParser(SH_SYNTAX)
          .parse(text, 'bash')
          .walk(START)
          .filter((item) => item.kind !== 'script')
          .map((item) =>
            item.kind === 'unwalked'
              ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
              : item.kind === 'unknown-program'
                ? `unknown ${[item.program, ...item.args].map(wordText).join(' ')}`
                : `${item.depth}:${item.script.variant} ${item.place.kind === 'local' ? item.place.cwd : item.place.via} ${[item.program, ...item.args].map(wordText).join(' ')}`,
          )
          .toArray();

        // Assert
        assert.deepEqual(seen, expected);
      }),
  );

  test('loops in loops, each of which writes a chain of values, are walked in a time that grows with their number', () => {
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
    const seen = new ShellParser(SH_SYNTAX)
      .parse(`${body}git push`, 'bash')
      .walk(START)
      .filter((item) => item.kind === 'program')
      .map((item) => {
        assert.ok(performance.now() < deadline, 'the walk took 10 s');
        return wordText(item.program);
      })
      .toArray();

    // Assert
    assert.deepEqual(seen, [':', ':', ':', ':', ':', 'git']);
  });

  test('a function that calls itself is read to a depth of 8 calls, and past it is an unwalked script', () => {
    // Act
    const seen = new ShellParser(SH_SYNTAX)
      .parse('f(){ git push; f; }; f', 'bash')
      .walk(START)
      .filter((item) => item.kind !== 'script')
      .map((item) =>
        item.kind === 'unwalked'
          ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
          : wordText(item.program),
      )
      .toArray();

    // Assert
    assert.deepEqual(seen, [
      ...Array.from({ length: 8 }, () => ['f', 'git']).flat(),
      'f',
      'unwalked depth by f',
    ]);
  });

  test('a return in a function ends its body', () => {
    // Act
    const seen = commands('f(){ return; git push; }; f; ls').filter((line) =>
      line.endsWith(' push'),
    );

    // Assert
    assert.deepEqual(seen, []);
  });

  test('an alias that two branches define with two texts is read again as a text the walk does not know', () => {
    // Act
    const seen = new ShellParser(SH_SYNTAX)
      .parse(
        'if test -n "$A"; then alias g=ls; else alias g=git; fi\ng push',
        'bash',
      )
      .walk(START)
      .filter((item) => item.kind !== 'script')
      .map((item) =>
        item.kind === 'unwalked'
          ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
          : `${item.kind} ${wordText(item.program)}`,
      )
      .toArray();

    // Assert
    assert.deepEqual(seen, [
      'program test',
      'program alias',
      'program alias',
      'program g',
      'unwalked unknown-text by g',
    ]);
  });

  test('an alias a function defines, declared in two branches with two texts, is read again as a text the walk does not know', () => {
    // Act
    const seen = new ShellParser(SH_SYNTAX)
      .parse(
        'shopt -s expand_aliases\nif a; then f() { alias g=rm; }; else f() { alias g=git; }; fi; f\ng push',
        'bash',
      )
      .walk(START)
      .filter((item) => item.kind !== 'script')
      .map((item) =>
        item.kind === 'unwalked'
          ? `unwalked ${item.reason} by ${wordText(item.by.program)}`
          : `${item.kind} ${[item.program, ...item.args].map(wordText).join(' ')}`,
      )
      .toArray();

    // Assert
    assert.deepEqual(seen, [
      'program shopt -s expand_aliases',
      'program a',
      'program f',
      'unwalked unknown-text by f',
      'program g push',
      'unwalked unknown-text by g',
    ]);
  });

  test('an export in an if with no else leaves the variable maybe unset', () => {
    // Act
    const [, command] = programs(
      'if test -n "$A"; then export GIT_INDEX_FILE=/tmp/b; fi; git commit',
    );

    // Assert
    assert.ok(command?.place.kind === 'local');
    assert.deepEqual(
      [command.name, command.place.environment.variables.get('GIT_INDEX_FILE')],
      ['git', MAYBE_UNSET],
    );
  });
});
