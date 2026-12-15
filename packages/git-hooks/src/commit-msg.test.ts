import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import type { CommitMsg } from './commit-message.ts';
import { repository } from './testing/pre-commit-repository.ts';

test('a commit-msg step reads the staged commit that git makes with the message: git commit --only gives it the named path, without a file that another session staged', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(
    folder.path,
    `import { type CommitMsg, Step, commitMsg } from '@zukhruf/git-hooks';
class Changes extends Step<CommitMsg> {
  readonly name = 'changes';
  async run({ message, commit }: CommitMsg) {
    return this.pass(JSON.stringify({
      subject: message.subject,
      changes: (await commit.changes()).map(({ change, path }) => [change, path]),
    }));
  }
}
await commitMsg([new Changes()]);
`,
    'commit-msg',
  );
  await repo.write('a.txt', 'first\n');
  await repo.git('add', 'a.txt');
  await repo.git('commit', '--quiet', '-m', 'first');
  await repo.write('a.txt', 'second\n');
  // Another session added b.txt to the index.
  await repo.write('b.txt', 'theirs\n');
  await repo.git('add', 'b.txt');

  // Act
  const result = await repo.commitWith(
    [],
    'fix(a): only a\n\nThe body.',
    '--only',
    '--',
    'a.txt',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const line = /^changes\s+(\{.*\})$/m.exec(result.stderr);
  assert.ok(line, result.stderr);
  assert.deepEqual(JSON.parse(line[1] ?? ''), {
    subject: 'fix(a): only a',
    changes: [['modified', 'a.txt']],
  });
});

test('the snapshot that a commit-msg step opens is gone after the hook, also when a later step throws, and no commit is made', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(
    folder.path,
    `import { type CommitMsg, Step, commitMsg } from '@zukhruf/git-hooks';
class Opens extends Step<CommitMsg> {
  readonly name = 'opens';
  async run({ commit }: CommitMsg) {
    const snapshot = await commit.snapshot();
    return this.pass(snapshot.folder);
  }
}
class Throws extends Step<CommitMsg> {
  readonly name = 'throws';
  async run(): Promise<never> {
    throw new Error('the second step threw');
  }
}
await commitMsg([new Opens(), new Throws()]);
`,
    'commit-msg',
  );
  await repo.write('a.txt', 'a\n');
  await repo.git('add', 'a.txt');

  // Act
  const result = await repo.commit('feat(a): a');

  // Assert
  assert.notEqual(result.code, 0, result.stderr);
  assert.match(result.stderr, /the second step threw/);
  const line = /^opens\s+(\S.*)$/m.exec(result.stderr);
  assert.ok(line, result.stderr);
  assert.equal(
    existsSync(line[1] ?? ''),
    false,
    'The hook must delete the snapshot after the step that threw',
  );
  assert.equal(await repo.git('rev-list', '--all', '--count'), '0\n');
});

test('a commit-msg step reads the staged commit but cannot stage files: generate is a type error there', () => {
  // A function that is never called: the type checker reads it.
  const run = async ({ commit }: CommitMsg) => {
    await commit.changes();
    // @ts-expect-error git commits the index after the commit-msg hook, so a commit-msg step has no generate.
    await commit.generate(['*'], async () => {});
  };
  assert.equal(typeof run, 'function');
});
