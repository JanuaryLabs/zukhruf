import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  type Script,
  type ScriptSource,
  ShellParser,
  type ShellVariant,
} from './index.ts';

// Each script of the walk says where its text comes from (ADR 0016): the line and the
// files the walk read are roots, and every other script names, in `in`, the script that
// holds its text.

const PARSER = await ShellParser.load();

// The scripts the walk yields for `line`, in order, from /start with HOME /home/me and a
// file reader over `files` (a path not in it is no such file).
async function scripts(
  line: string,
  variant: ShellVariant,
  files: Readonly<Record<string, string>> = {},
): Promise<Script[]> {
  const reached = await Array.fromAsync(
    PARSER.parse(line, variant).walk({
      cwd: '/start',
      environment: {
        variables: new Map([['HOME', { kind: 'set', value: '/home/me' }]]),
        rest: 'unset',
      },
      read: (path) => {
        if (Object.hasOwn(files, path)) return files[path]!;
        throw Object.assign(new Error(`cannot read ${path}`), {
          code: 'ENOENT',
        });
      },
    }),
  );
  return reached.filter((item) => item.kind === 'script');
}

// The script whose text is `text`; fails where none or more than one is.
function scriptOf(all: readonly Script[], text: string): Script {
  const found = all.filter((script) => script.text === text);
  assert.equal(found.length, 1, `one script of text ${JSON.stringify(text)}`);
  return found[0]!;
}

// The script that holds `source`'s text, or the root kind for a root.
const holder = (source: ScriptSource): Script | string =>
  'in' in source ? source.in : source.kind;

void test('the line is a root of kind line', async () => {
  // Act
  const all = await scripts('git status', 'bash');

  // Assert
  assert.deepEqual(
    all.map(({ source }) => source),
    [{ kind: 'line' }],
  );
});

void test.each(
  [
    ["bash -c 'git push'", 'bash', 'git push', 'argument'],
    ["ssh host 'git push'", 'bash', 'git push', 'argument'],
    ["bash <<'EOF'\ngit push\nEOF", 'bash', 'git push\n', 'heredoc'],
    ["bash <<< 'git push'", 'bash', 'git push\n', 'here-string'],
    ["echo 'git push' | bash", 'bash', 'git push\n', 'pipe'],
    ["eval 'git push'", 'bash', 'git push', 'eval'],
    ["emulate sh -c 'git push'", 'zsh', 'git push', 'emulate'],
    ["trap 'git push' INT", 'bash', 'git push', 'trap'],
    ['a=(git push); "${a[@]}"', 'bash', "'git' 'push'", 'array'],
    ['x="git push"; $x', 'bash', "'git' 'push'", 'split'],
  ] as const,
  ([line, variant, text, kind]) =>
    test(`the ${kind} script of ${JSON.stringify(line)} is in the line`, async () => {
      // Act
      const all = await scripts(line, variant);

      // Assert
      const script = scriptOf(all, text);
      assert.equal(script.source.kind, kind);
      assert.equal(holder(script.source), all[0]);
      assert.equal(all[0]!.source.kind, 'line');
    }),
);

void test('a script that `bash -c` gives a heredoc is in that script, not the line', async () => {
  // Act
  const all = await scripts(`bash -c 'bash <<< "git push"'`, 'bash');

  // Assert
  const argument = scriptOf(all, 'bash <<< "git push"');
  const fed = scriptOf(all, 'git push\n');
  assert.equal(fed.source.kind, 'here-string');
  assert.equal(holder(fed.source), argument);
  assert.equal(holder(argument.source), all[0]);
});

void test('an alias the line defines and uses is in the line and defined in it', async () => {
  // Act
  const all = await scripts('alias g=git\ng push', 'bash');

  // Assert
  const alias = scriptOf(all, 'git push');
  assert.equal(alias.source.kind, 'alias');
  assert.equal(holder(alias.source), all[0]);
  assert.equal(
    alias.source.kind === 'alias' ? alias.source.definedIn : null,
    all[0],
  );
});

void test('an EXIT trap is in the script that set it, where the shell that runs it exits', async () => {
  // Act
  const all = await scripts(`bash -c "trap 'git push' EXIT"`, 'bash');

  // Assert
  const setter = scriptOf(all, "trap 'git push' EXIT");
  const action = scriptOf(all, 'git push');
  assert.equal(action.source.kind, 'trap');
  assert.equal(holder(action.source), setter);
});

void test('a sourced file is a root of kind file with its path', async () => {
  // Act
  const all = await scripts('. /start/a.sh', 'bash', {
    '/start/a.sh': 'git fetch\n',
  });

  // Assert
  assert.deepEqual(scriptOf(all, 'git fetch\n').source, {
    kind: 'file',
    path: '/start/a.sh',
  });
});

void test('/dev/null on a shell stdin is a root of kind file', async () => {
  // Act
  const all = await scripts('bash < /dev/null', 'bash');

  // Assert
  assert.deepEqual(scriptOf(all, '').source, {
    kind: 'file',
    path: '/dev/null',
  });
});

void test('a startup file is a root of kind startup-file with its path', async () => {
  // Act
  const all = await scripts(`zsh -c 'git status'`, 'zsh', {
    '/etc/zshenv': '',
    '/home/me/.zshenv': 'git fetch\n',
  });

  // Assert
  assert.deepEqual(scriptOf(all, 'git fetch\n').source, {
    kind: 'startup-file',
    path: '/home/me/.zshenv',
  });
});

void test('an alias ~/.zshenv defines and the -c text uses is in the -c text and defined in the startup file', async () => {
  // Arrange
  await using home = await new TemporaryFiles().directory('shell-source-', {
    files: { '.zshenv': 'alias g=git\n' },
  });

  // Act
  const all = (
    await Array.fromAsync(
      PARSER.parse(`zsh -c 'g push --force'`, 'zsh').walk({
        cwd: '/start',
        environment: {
          variables: new Map([['HOME', { kind: 'set', value: home.path }]]),
          rest: 'unset',
        },
        // Only the temporary home is read, so the machine's /etc/zshenv stays out.
        read: (path) => {
          if (path.startsWith(`${home.path}/`))
            return readFileSync(path, 'utf8');
          throw Object.assign(new Error(`cannot read ${path}`), {
            code: 'ENOENT',
          });
        },
      }),
    )
  ).filter((item) => item.kind === 'script');

  // Assert
  const argument = scriptOf(all, 'g push --force');
  const zshenv = scriptOf(all, 'alias g=git\n');
  const alias = scriptOf(all, 'git push --force');
  assert.equal(alias.source.kind, 'alias');
  assert.equal(holder(alias.source), argument);
  assert.equal(
    alias.source.kind === 'alias' ? alias.source.definedIn : null,
    zshenv,
  );
  assert.equal(argument.source.kind, 'argument');
  assert.equal(holder(argument.source), all[0]);
  assert.equal(all[0]!.source.kind, 'line');
  assert.deepEqual(zshenv.source, {
    kind: 'startup-file',
    path: join(home.path, '.zshenv'),
  });
});
