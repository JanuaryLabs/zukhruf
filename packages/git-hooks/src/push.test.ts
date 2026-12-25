import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { type IncomingMessage, createServer } from 'node:http';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { Format, type Push, Step, prePush } from './index.ts';
import { prePush as runPrePush } from './testing.ts';
import { repository } from './testing/pre-push-repository.ts';

const zukhrufModules = new URL('../../../node_modules', import.meta.url)
  .pathname;

// A hook whose one step gives the remote and the ref updates that prePush
// read, as JSON on its outcome line.
const showUpdates = `import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Show extends Step<Push> {
  readonly name = 'updates';
  async run(push: Push) {
    return this.pass(JSON.stringify({ remote: push.remote, updates: push.updates }));
  }
}
await prePush([new Show()]);
`;

interface Shown {
  remote: { name: string; url: string };
  updates: Record<string, string | undefined>[];
}

function shown(stderr: string): Shown {
  const line = /^updates\s+(\{.*\})$/m.exec(stderr);
  assert.ok(line, `The hook must print the updates:\n${stderr}`);
  const value: unknown = JSON.parse(line[1] ?? '');
  assert.ok(isShown(value), `not the updates: ${stderr}`);
  return value;
}

function isShown(value: unknown): value is Shown {
  return (
    typeof value === 'object' &&
    value !== null &&
    'remote' in value &&
    'updates' in value &&
    Array.isArray(value.updates)
  );
}

test('the first push of a history to an empty remote is a create with no base, so a step checks the whole history', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showUpdates);
  await repo.write('a.txt', 'a\n');
  const head = await repo.commit('first');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(shown(result.stderr), {
    remote: { name: 'origin', url: repo.remote },
    updates: [
      {
        kind: 'create',
        localRef: 'refs/heads/main',
        localSha: head,
        remoteRef: 'refs/heads/main',
        remoteSha: '0'.repeat(40),
        head,
      },
    ],
  });
});

test('a new branch is a create whose base is the newest commit that the remote has, from the commits that no remote ref has', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showUpdates);
  await repo.write('a.txt', 'a\n');
  const pushed = await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.git('switch', '--quiet', '--create', 'feature');
  await repo.write('b.txt', 'b\n');
  await repo.commit('second');
  await repo.write('c.txt', 'c\n');
  const head = await repo.commit('third');

  // Act
  const result = await repo.push('--quiet', 'origin', 'feature');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const [update] = shown(result.stderr).updates;
  assert.equal(update?.kind, 'create');
  assert.equal(update.head, head);
  assert.equal(
    update.base,
    pushed,
    'The base is the parent of the first commit that the remote does not have',
  );
});

test('an update has the remote sha as its base', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showUpdates);
  await repo.write('a.txt', 'a\n');
  const pushed = await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.write('b.txt', 'b\n');
  const head = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const [update] = shown(result.stderr).updates;
  assert.equal(update?.kind, 'update');
  assert.equal(update.remoteSha, pushed);
  assert.equal(update.base, pushed);
  assert.equal(update.head, head);
});

test('a force push over a remote commit that was never fetched gets its base from the commits that no remote ref has', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showUpdates);
  await repo.write('a.txt', 'a\n');
  const pushed = await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');
  // Another clone pushes a commit that this repo never fetches.
  const other = join(repo.top, 'other');
  await repo.gitIn(repo.top, 'clone', '--quiet', repo.remote, other);
  await writeFile(join(other, 'x.txt'), 'x\n');
  await repo.gitIn(other, 'add', 'x.txt');
  await repo.gitIn(other, 'commit', '--quiet', '-m', 'unseen');
  await repo.gitIn(other, 'push', '--quiet', 'origin', 'main');
  const unseen = (await repo.gitIn(other, 'rev-parse', 'HEAD')).trim();
  await repo.write('b.txt', 'b\n');
  const head = await repo.commit('second');

  // Act
  const result = await repo.push('--quiet', '--force', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const [update] = shown(result.stderr).updates;
  assert.equal(update?.kind, 'update');
  assert.equal(update.remoteSha, unseen);
  assert.equal(
    update.base,
    pushed,
    'The remote sha is not in the local repo, so the base is the parent of the first commit that no remote ref has',
  );
  assert.equal(update.head, head);
});

test('a push of a commit that the remote has already has an empty range: the base is the head', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showUpdates);
  await repo.write('a.txt', 'a\n');
  const head = await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main:refs/heads/copy');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const [update] = shown(result.stderr).updates;
  assert.equal(update?.kind, 'create');
  assert.equal(update.remoteRef, 'refs/heads/copy');
  assert.equal(update.base, head);
  assert.equal(update.head, head);
});

test('a push that deletes a ref gives a delete with no head and no base', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showUpdates);
  await repo.write('a.txt', 'a\n');
  const pushed = await repo.commit('first');
  await repo.git('push', '--quiet', 'origin', 'main', 'main:refs/heads/copy');

  // Act
  const result = await repo.push('--quiet', 'origin', ':refs/heads/copy');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(shown(result.stderr).updates, [
    {
      kind: 'delete',
      localRef: '(delete)',
      localSha: '0'.repeat(40),
      remoteRef: 'refs/heads/copy',
      remoteSha: pushed,
    },
  ]);
});

// A hook whose one step gives, for each create or update, the tree of its
// head and its diff entries, by the remote ref, as JSON on its outcome line.
const showChanges = `import { type Push, Step, prePush } from '@zukhruf/git-hooks';
const byPath = (left: { path: string }, right: { path: string }) =>
  left.path < right.path ? -1 : 1;
class Show extends Step<Push> {
  readonly name = 'changes';
  async run(push: Push) {
    const shown: Record<string, unknown> = {};
    for (const update of push.updates)
      if (update.kind !== 'delete')
        shown[update.remoteRef] = {
          tree: (await push.tree(update.head)).id,
          changes: (await push.changes(update)).toSorted(byPath),
        };
    return this.pass(JSON.stringify(shown));
  }
}
await prePush([new Show()]);
`;

function shownChanges(stderr: string): unknown {
  const line = /^changes\s+(\{.*\})$/m.exec(stderr);
  assert.ok(line, `The hook must print the changes:\n${stderr}`);
  return JSON.parse(line[1] ?? '');
}

test('the first push of a history to an empty remote diffs from the empty tree: each path of the head is added, and the tree is the tree of the head', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showChanges);
  await repo.write('a.txt', 'a\n');
  const head = await repo.commit('first');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(shownChanges(result.stderr), {
    'refs/heads/main': {
      tree: (await repo.git('rev-parse', `${head}^{tree}`)).trim(),
      changes: [
        { change: 'added', path: '.husky/pre-push', kind: 'link' },
        { change: 'added', path: '.husky/pre-push.ts', kind: 'file' },
        { change: 'added', path: 'a.txt', kind: 'file' },
        { change: 'added', path: 'package.json', kind: 'file' },
      ],
    },
  });
});

test('the diff entries of a ref update go from its base to its head: an update from the remote sha, with a deletion; a new branch from the newest commit that the remote has, not from the empty tree; and a commit that the remote has, with none', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, showChanges);
  await repo.write('a.txt', 'a1\n');
  await repo.write('b.txt', 'b\n');
  const first = await repo.commit('first');
  await repo.push('--quiet', 'origin', 'main');
  await repo.write('a.txt', 'a2\n');
  await rm(join(repo.root, 'b.txt'));
  const second = await repo.commit('second');
  await repo.write('c.txt', 'c\n');
  const third = await repo.commit('third');
  const treeOf = async (sha: string) =>
    (await repo.git('rev-parse', `${sha}^{tree}`)).trim();

  // Act
  const result = await repo.push(
    '--quiet',
    'origin',
    `${second}:refs/heads/main`,
    `${third}:refs/heads/feature`,
    `${first}:refs/heads/copy`,
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(shownChanges(result.stderr), {
    'refs/heads/main': {
      tree: await treeOf(second),
      changes: [
        { change: 'modified', path: 'a.txt', kind: 'file' },
        { change: 'deleted', path: 'b.txt' },
      ],
    },
    'refs/heads/feature': {
      tree: await treeOf(third),
      changes: [
        { change: 'modified', path: 'a.txt', kind: 'file' },
        { change: 'deleted', path: 'b.txt' },
        { change: 'added', path: 'c.txt', kind: 'file' },
      ],
    },
    'refs/heads/copy': { tree: await treeOf(first), changes: [] },
  });
});

test('a pre-push step that fails stops the push with its reason, and no step runs after it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(
    folder.path,
    `import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Refuse extends Step<Push> {
  readonly name = 'refuse';
  async run() {
    return this.fail('this repo takes no push today');
  }
}
class After extends Step<Push> {
  readonly name = 'after';
  async run() {
    return this.pass('ran after the failed step');
  }
}
await prePush([new Refuse(), new After()]);
`,
  );
  await repo.write('a.txt', 'a\n');
  await repo.commit('first');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, 'The step fails');
  assert.match(result.stderr, /^refuse\s+this repo takes no push today$/m);
  assert.match(result.stderr, /^✖ push stopped by the pre-push hook$/m);
  assert.doesNotMatch(result.stderr, /ran after the failed step/);
  assert.equal(
    await repo.gitIn(repo.top, '--git-dir', repo.remote, 'rev-list', '--all'),
    '',
    'The remote must get no commit',
  );
});

test("the snapshot of a pushed head runs none of the user's git hooks: neither the reference-transaction hook that the clone fires nor the post-checkout hook that the checkout fires, from the core.hooksPath of the global git config", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(
    folder.path,
    `import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Read extends Step<Push> {
  readonly name = 'read';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete') return this.fail('no head');
    const snapshot = await push.snapshot(update.head);
    return this.pass(JSON.stringify({
      file: await readFile(join(snapshot.folder, 'a.txt'), 'utf8'),
      marks: (await readdir(join(snapshot.folder, '.git'))).filter((name) => name.startsWith('ran-')),
    }));
  }
}
await prePush([new Read()]);
`,
    { GIT_CONFIG_GLOBAL: join(folder.path, 'global.gitconfig') },
  );
  await repo.write('a.txt', 'checked out\n');
  await repo.commit('first');
  // The global git config of the user, written after the base commit, so the
  // push is the first git command that reads it.
  // Each hook leaves a mark in the git folder of the repo that ran it.
  await mkdir(join(folder.path, 'global-hooks'));
  for (const name of ['reference-transaction', 'post-checkout'])
    await writeFile(
      join(folder.path, 'global-hooks', name),
      '#!/bin/sh\ntouch "$(git rev-parse --git-dir)/ran-$(basename "$0")"\n',
      { mode: 0o755 },
    );
  await writeFile(
    join(folder.path, 'global.gitconfig'),
    `[core]\n\thooksPath = ${join(folder.path, 'global-hooks')}\n`,
  );

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const line = /^read\s+(\{.*\})$/m.exec(result.stderr);
  assert.ok(line, result.stderr);
  assert.deepEqual(
    JSON.parse(line[1] ?? ''),
    { file: 'checked out\n', marks: [] },
    'The snapshot must hold the head, and no global hook must run in it',
  );
  await repo.gitIn(folder.path, 'clone', '--quiet', repo.root, 'control');
  assert.deepEqual(
    (await readdir(join(folder.path, 'control/.git')))
      .filter((name) => name.startsWith('ran-'))
      .toSorted(),
    ['ran-post-checkout', 'ran-reference-transaction'],
    'A clone outside the hook, with the same global git config, runs both hooks',
  );
});

// A hook whose one step is the moment when another session works in the repo:
// it runs the shell script `peer.sh` beside the repo one time.
const peerActs = `import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Peer extends Step<Push> {
  readonly name = 'peer';
  async run() {
    if (!existsSync('../peer.sh')) return this.pass('no peer');
    execFileSync('sh', ['-e', '../peer.sh']);
    rmSync('../peer.sh');
    return this.pass('a peer worked in the repo');
  }
}
await prePush([new Peer()]);
`;

type PushRepository = Awaited<ReturnType<typeof repository>>;

// Serves the bare remote of `repo` over http with git's own CGI program, and
// makes it the URL of `origin`.
async function overHttp(repo: PushRepository): Promise<AsyncDisposable> {
  const backend = join(
    (await repo.git('--exec-path')).trim(),
    'git-http-backend',
  );
  const answer = async (request: IncomingMessage) => {
    const url = new URL(request.url ?? '', 'http://127.0.0.1');
    const cgi = await new Command(backend, [], {
      env: {
        ...repo.environment,
        GIT_PROJECT_ROOT: repo.top,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: 'test',
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers['content-type'],
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'],
      },
      clock: globalThis,
    }).run({ input: await buffer(request) });
    if (cgi.exitCode !== 0) throw new ExitError('git http-backend', cgi);
    const [head = '', ...body] = cgi.stdout.split('\r\n\r\n');
    return {
      headers: new Map(
        head.split('\r\n').map((line) => {
          const colon = line.indexOf(': ');
          return [line.slice(0, colon), line.slice(colon + 2)] as const;
        }),
      ),
      body: body.join('\r\n\r\n'),
    };
  };
  const server = createServer((request, response) => {
    answer(request).then(
      ({ headers, body }) => {
        response.statusCode = Number.parseInt(headers.get('Status') ?? '200');
        response.setHeaders(headers);
        response.end(body);
      },
      (error: unknown) => response.destroy(new Error('CGI', { cause: error })),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || address === null)
    throw new TypeError('The git server listens on no port');
  await repo.git(
    'remote',
    'set-url',
    'origin',
    `http://127.0.0.1:${address.port}/remote.git`,
  );
  return server;
}

const remoteRefs = async (repo: PushRepository) =>
  repo.gitIn(
    repo.top,
    '--git-dir',
    repo.remote,
    'for-each-ref',
    '--format=%(objectname) %(refname)',
  );

test('a commit that another session makes on the pushed branch while the hook runs stops a push over http, where git would send it although no step judged it, and the next push sends it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await using _ = await overHttp(repo);
  await repo.write('a.txt', 'a\n');
  await repo.commit('judged');
  await writeFile(
    join(repo.top, 'peer.sh'),
    'git commit --quiet --no-verify --allow-empty -m peer\n',
  );

  // Act
  const stopped = await repo.push('--quiet', 'origin', 'main');
  const refsAfterStop = await remoteRefs(repo);
  const next = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(stopped.code, 0, 'The push must stop');
  assert.match(
    stopped.stderr,
    /^✖ refs\/heads\/main moved while the hook ran: the steps judged what was there before; push again$/m,
  );
  assert.equal(refsAfterStop, '', 'The remote must get no commit');
  assert.equal(next.code, 0, next.stderr);
  const peer = (await repo.git('rev-parse', 'main')).trim();
  assert.equal(await remoteRefs(repo), `${peer} refs/heads/main\n`);
});

test('a push of HEAD over http stops when another session switches HEAD to a branch with another commit while the hook runs', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await using _ = await overHttp(repo);
  await repo.write('a.txt', 'a\n');
  await repo.commit('judged');
  await writeFile(
    join(repo.top, 'peer.sh'),
    'git switch --quiet --create other\ngit commit --quiet --no-verify --allow-empty -m peer\n',
  );

  // Act
  const result = await repo.push('--quiet', 'origin', 'HEAD:refs/heads/main');

  // Assert
  assert.notEqual(result.code, 0, 'The push must stop');
  assert.match(result.stderr, /^✖ HEAD moved while the hook ran: /m);
  assert.equal(await remoteRefs(repo), '', 'The remote must get no commit');
});

test('a push over http stops with its reason when another session renames the pushed branch while the hook runs', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await using _ = await overHttp(repo);
  await repo.write('a.txt', 'a\n');
  await repo.commit('judged');
  await writeFile(join(repo.top, 'peer.sh'), 'git branch -m main renamed\n');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, 'The push must stop');
  assert.match(
    result.stderr,
    /^✖ refs\/heads\/main moved while the hook ran: /m,
  );
  assert.equal(await remoteRefs(repo), '', 'The remote must get no commit');
});

test('a commit that another session makes on a branch that the push does not send lets a push over http go out', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await using _ = await overHttp(repo);
  await repo.write('a.txt', 'a\n');
  const judged = await repo.commit('judged');
  await repo.git('switch', '--quiet', '--create', 'other');
  await writeFile(
    join(repo.top, 'peer.sh'),
    'git commit --quiet --no-verify --allow-empty -m peer\n',
  );

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await remoteRefs(repo), `${judged} refs/heads/main\n`);
});

test('a commit that another session makes on the pushed branch while the hook runs stops a push to a path too', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await repo.write('a.txt', 'a\n');
  await repo.commit('judged');
  await writeFile(
    join(repo.top, 'peer.sh'),
    'git commit --quiet --no-verify --allow-empty -m peer\n',
  );

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.notEqual(result.code, 0, 'The push must stop');
  assert.match(
    result.stderr,
    /^✖ refs\/heads\/main moved while the hook ran: the steps judged what was there before; push again$/m,
  );
  assert.equal(await remoteRefs(repo), '', 'The remote must get no commit');
});

test('a push of several refs over http sends nothing when another session moves the first one while the hook runs', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await using _ = await overHttp(repo);
  await repo.write('a.txt', 'a\n');
  await repo.commit('judged');
  await repo.git('tag', 'v1');
  await repo.git('tag', 'v2');
  await writeFile(
    join(repo.top, 'peer.sh'),
    'git commit --quiet --no-verify --allow-empty -m peer\n',
  );

  // Act
  const result = await repo.push('--quiet', 'origin', 'main', 'v1', 'v2');

  // Assert
  assert.notEqual(result.code, 0, 'The push must stop');
  assert.match(
    result.stderr,
    /^✖ refs\/heads\/main moved while the hook ran: /m,
  );
  assert.equal(await remoteRefs(repo), '', 'The remote must get no ref');
});

test('no commit goes out unjudged over http when another session commits on the first pushed ref between two git commands that the hook runs after its last step', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  // The hook runs a git of its own from ../bin. Once the step has ended, that
  // git makes the commit of the other session before the second command, so a
  // hook that reads the refs one by one has read main already.
  const repo = await repository(
    folder.path,
    `import { writeFileSync } from 'node:fs';
import { type Push, Step, prePush } from '@zukhruf/git-hooks';
process.env.PATH = \`\${process.cwd()}/../bin:\${process.env.PATH}\`;
class Judge extends Step<Push> {
  readonly name = 'judge';
  async run() {
    writeFileSync('../judged', '');
    return this.pass('judged');
  }
}
await prePush([new Judge()]);
`,
  );
  await using _ = await overHttp(repo);
  await mkdir(join(repo.top, 'bin'));
  await writeFile(
    join(repo.top, 'bin/git'),
    `#!/bin/sh
PATH="\${PATH#*:}"
if [ -e ../judged ]; then
  echo >> ../commands
  if [ "$(wc -l < ../commands)" -eq 2 ]; then
    git commit --quiet --no-verify --allow-empty -m peer
  fi
fi
exec git "$@"
`,
    { mode: 0o755 },
  );
  await repo.write('a.txt', 'a\n');
  const judged = await repo.commit('judged');
  await repo.git('tag', 'v1');
  await repo.git('tag', 'v2');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main', 'v1', 'v2');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.ok(existsSync(join(repo.top, 'commands')), 'The hook read the refs');
  assert.equal(
    await remoteRefs(repo),
    `${judged} refs/heads/main\n${judged} refs/tags/v1\n${judged} refs/tags/v2\n`,
  );
});

test('a push whose second and third refs moved names those two and not the first', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await repo.write('a.txt', 'a\n');
  const judged = await repo.commit('judged');
  await repo.git('branch', 'other');
  await repo.write('a.txt', 'b\n');
  await repo.commit('peer');
  const absent = '0'.repeat(40);

  // Act
  const outcomes = await runPrePush(
    {
      root: repo.root,
      environment: repo.environment,
      remote: { name: 'origin', url: repo.remote },
      input: [
        `refs/heads/other ${judged} refs/heads/other ${absent}`,
        `refs/heads/main ${judged} refs/heads/main ${absent}`,
        `refs/heads/größe ${judged} refs/heads/größe ${absent}`,
      ].join('\n'),
    },
    [],
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'refs/heads/main and refs/heads/größe moved while the hook ran: the steps judged what was there before; push again',
    },
  ]);
});

test('a branch whose name is not valid UTF-8 and that did not move goes out', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await repo.write('a.txt', 'a\n');
  const judged = await repo.commit('judged');
  // Files of git hold the name, since the file system of macOS takes no such
  // name, and an argument of a program is UTF-8 here.
  const name = Buffer.from('refs/heads/caf\xe9', 'latin1');
  await writeFile(
    join(repo.root, '.git/packed-refs'),
    Buffer.concat([Buffer.from(`${judged} `), name, Buffer.from('\n')]),
  );
  await appendFile(
    join(repo.root, '.git/config'),
    Buffer.concat([
      Buffer.from('[remote "origin"]\n\tpush = '),
      name,
      Buffer.from(':refs/heads/cafe\n'),
    ]),
  );

  // Act
  const result = await repo.push('--quiet', 'origin');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await remoteRefs(repo), `${judged} refs/heads/cafe\n`);
});

test('a ref that moved is the last outcome of prePush of the testing entry, named one time when the push sends it to two remote refs', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await repo.write('a.txt', 'a\n');
  const judged = await repo.commit('judged');
  await repo.write('a.txt', 'b\n');
  await repo.commit('peer');

  // Act
  const outcomes = await runPrePush(
    {
      root: repo.root,
      environment: repo.environment,
      remote: { name: 'origin', url: repo.remote },
      input: [
        `refs/heads/main ${judged} refs/heads/main ${'0'.repeat(40)}`,
        `refs/heads/main ${judged} refs/heads/copy ${'0'.repeat(40)}`,
      ].join('\n'),
    },
    [],
  );

  // Assert
  assert.deepEqual(outcomes, [
    {
      kind: 'fail',
      message:
        'refs/heads/main moved while the hook ran: the steps judged what was there before; push again',
    },
  ]);
});

test('a step that moves the pushed branch and fails, as MergeUpstream does, is the last outcome of the push', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await repo.write('a.txt', 'a\n');
  const judged = await repo.commit('judged');
  class Merge extends Step<Push> {
    readonly name = 'merge';
    async run() {
      await repo.git('commit', '--quiet', '--allow-empty', '-m', 'merge');
      return this.fail('merged; push again');
    }
  }

  // Act
  const outcomes = await runPrePush(
    {
      root: repo.root,
      environment: repo.environment,
      remote: { name: 'origin', url: repo.remote },
      input: `refs/heads/main ${judged} refs/heads/main ${'0'.repeat(40)}`,
    },
    [new Merge()],
  );

  // Assert
  assert.deepEqual(outcomes, [{ kind: 'fail', message: 'merged; push again' }]);
});

test('a deleted ref, a commit named by its sha and an annotated tag that did not move give the push no outcome after the steps', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(folder.path, peerActs);
  await repo.write('a.txt', 'a\n');
  const judged = await repo.commit('judged');
  await repo.git('tag', '--annotate', '--message=v1', 'v1');
  const tag = (await repo.git('rev-parse', 'refs/tags/v1')).trim();
  const absent = '0'.repeat(40);

  // Act
  const outcomes = await runPrePush(
    {
      root: repo.root,
      environment: repo.environment,
      remote: { name: 'origin', url: repo.remote },
      input: [
        `(delete) ${absent} refs/heads/old ${judged}`,
        `${judged} ${judged} refs/heads/main ${absent}`,
        `refs/tags/v1 ${tag} refs/tags/v1 ${absent}`,
      ].join('\n'),
    },
    [],
  );

  // Assert
  assert.deepEqual(outcomes, []);
});

// An Nx workspace of npm with three projects, installed the way npm installs
// it: a real node_modules with the workspace links, nx (linked from
// zukhruf's install, since no test may install from the registry), and npm's
// hidden lockfile. The committed package-lock.json matches the install.
async function workspace(folder: string, hook: string) {
  const repo = await repository(folder, hook);
  const names = ['a', 'b', 'c'];
  const nxVersion = '23.2.1';
  await repo.write('.gitignore', 'node_modules\n.nx\n');
  await repo.write(
    'package.json',
    '{ "name": "probe", "private": true, "type": "module", "workspaces": ["packages/*"] }\n',
  );
  await repo.write('nx.json', '{}\n');
  const packages: Record<string, object> = {
    'node_modules/nx': { version: nxVersion, license: 'MIT' },
  };
  for (const name of names) {
    await repo.write(
      `packages/${name}/package.json`,
      `${JSON.stringify({ name: `@probe/${name}`, version: '0.0.0', type: 'module' })}\n`,
    );
    await repo.write(`packages/${name}/index.js`, 'export const value = 1;\n');
    packages[`node_modules/@probe/${name}`] = {
      resolved: `packages/${name}`,
      link: true,
    };
    packages[`packages/${name}`] = { name: `@probe/${name}`, version: '0.0.0' };
    await mkdir(join(repo.root, 'node_modules/@probe'), { recursive: true });
    await symlink(
      `../../packages/${name}`,
      join(repo.root, `node_modules/@probe/${name}`),
    );
  }
  await symlink(join(zukhrufModules, 'nx'), join(repo.root, 'node_modules/nx'));
  await mkdir(join(repo.root, 'node_modules/.bin'));
  await symlink(
    '../nx/dist/bin/nx.js',
    join(repo.root, 'node_modules/.bin/nx'),
  );
  await repo.write(
    'node_modules/.package-lock.json',
    `${JSON.stringify({ name: 'probe', lockfileVersion: 3, requires: true, packages }, null, 2)}\n`,
  );
  await repo.write(
    'package-lock.json',
    `${JSON.stringify(
      {
        name: 'probe',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'probe', workspaces: ['packages/*'] },
          ...packages,
        },
      },
      null,
      2,
    )}\n`,
  );
  return repo;
}

test('nx in the packaged snapshot of a pushed head sees a clean checkout of the head: nx affected lists the projects of the pushed range, and not the edits or new files in the working tree', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(
    folder.path,
    `import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Affected extends Step<Push> {
  readonly name = 'affected';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete' || update.base === undefined)
      return this.fail('no range');
    const affected = (...range: string[]) =>
      push
        .snapshot(update.head, { packages: true })
        .then(async (snapshot) => (await snapshot.bin('nx', ['show', 'projects', '--affected', ...range, '--json'])).stdout);
    const ranged = await affected(\`--base=\${update.base}\`, \`--head=\${update.head}\`);
    const uncommitted = await affected(\`--base=\${update.base}\`);
    return this.pass(JSON.stringify({ ranged: JSON.parse(ranged), uncommitted: JSON.parse(uncommitted) }));
  }
}
await prePush([new Affected()]);
`,
  );
  await repo.commit('base');
  await repo.git('push', '--quiet', 'origin', 'main');
  await repo.write('packages/a/index.js', 'export const value = 2;\n');
  await repo.commit('change a');
  // A peer's edit and a new file, both only in the working tree.
  await repo.write('packages/b/index.js', 'export const value = 3;\n');
  await repo.git('add', 'packages/b/index.js');
  await repo.write('packages/c/new.js', 'export const added = true;\n');

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  const line = /^affected\s+(\{.*\})$/m.exec(result.stderr);
  assert.ok(line, result.stderr);
  assert.deepEqual(JSON.parse(line[1] ?? ''), {
    ranged: ['@probe/a'],
    uncommitted: ['@probe/a'],
  });
  assert.equal(
    existsSync(join(repo.root, '.nx')),
    false,
    'nx must not write the .nx folder of the working tree',
  );
  assert.equal(
    await repo.git('diff', '--cached', '--name-only'),
    'packages/b/index.js\n',
    'The index of the repo must keep what the peer staged',
  );
});

test('a build task that runs git init and git config in its own temp folder makes a repo there, and the git config of the pushing repo does not change', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await workspace(
    folder.path,
    `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build()]);
`,
  );
  const taskRepo = join(repo.top, 'task-repo');
  // A task such as a CLI test that makes a repo of its own in a temp folder.
  await repo.write(
    'tools/git-init.mjs',
    `import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
const [folder] = process.argv.slice(2);
mkdirSync(folder);
execFileSync('git', ['init', '--quiet'], { cwd: folder });
execFileSync('git', ['config', 'probe.owner', 'task'], { cwd: folder });
writeFileSync(\`\${folder}/staged.txt\`, 'staged\\n');
execFileSync('git', ['add', 'staged.txt'], { cwd: folder });
`,
  );
  await repo.write(
    'packages/a/package.json',
    `${JSON.stringify({
      name: '@probe/a',
      version: '0.0.0',
      type: 'module',
      nx: {
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: { command: `node tools/git-init.mjs ${taskRepo}` },
          },
        },
      },
    })}\n`,
  );
  await repo.commit('a task that runs git in a temp folder');
  const config = await readFile(join(repo.root, '.git/config'));

  // Act
  // With --git-dir and --work-tree, git gives the hook GIT_DIR and
  // GIT_WORK_TREE of the pushing repo.
  const result = await repo.pushWith(
    [`--git-dir=${join(repo.root, '.git')}`, `--work-tree=${repo.root}`],
    '--quiet',
    'origin',
    'main',
  );

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    (await readFile(join(repo.root, '.git/config'))).toString(),
    config.toString(),
    'The git config of the pushing repo must not change',
  );
  assert.equal(
    (await repo.gitIn(taskRepo, 'config', '--local', 'probe.owner')).trim(),
    'task',
    'git init must make a repo in the temp folder, with the config that the task wrote',
  );
  assert.equal(
    (await repo.gitIn(taskRepo, 'rev-parse', '--absolute-git-dir')).trim(),
    join(taskRepo, '.git'),
  );
  assert.equal(
    await repo.gitIn(taskRepo, 'ls-files'),
    'staged.txt\n',
    'git add must write the index of the temp repo',
  );
});

test('prePush takes only pre-push steps: a pre-commit step is a type error', () => {
  // A function that is never called: the type checker reads it.
  const hook = () =>
    // @ts-expect-error a Step<Commit> has no push to judge.
    prePush([new Format()]);
  assert.equal(typeof hook, 'function');
});
