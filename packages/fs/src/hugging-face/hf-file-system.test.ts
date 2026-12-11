import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

import { HubApiError } from '@huggingface/hub';

import { test } from '@zukhruf/parameterized-test';

import { FileNotFoundError, TemporaryFiles } from '../index.ts';
import { HfFileSystem, type HfFileSystemOptions } from './index.ts';

const commit = 'd56462d0e63a25450459c4f213e49ffdb866f7f9';

interface HubRepository {
  readonly name: string;
  readonly commit: string;
  readonly files: Readonly<Record<string, string>>;
  /** The token that a private repository takes. */
  readonly token?: string;
}

/**
 * A local Hub with one dataset repository. It answers the two requests that
 * downloadFileToCacheDir of @huggingface/hub 2.18.1 sends for a file: the
 * paths-info POST of its path at the revision, and the resolve GET of the
 * file, first with `Range: bytes=0-0` and then whole, as the Hub does. A path
 * that the commit does not have gets `[]` from paths-info, as the Hub gives.
 */
async function fakeHub(repository: HubRepository) {
  const requests: string[] = [];
  const pathsInfo = `/api/datasets/${repository.name}/paths-info/${repository.commit}`;
  const resolve = `/datasets/${repository.name}/resolve/${repository.commit}/`;
  const server = createServer((request, response) => {
    void (async () => {
      const url = request.url ?? '';
      requests.push(`${request.method} ${url}`);
      const body = await text(request);
      if (
        repository.token !== undefined &&
        request.headers.authorization !== `Bearer ${repository.token}`
      ) {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            error: 'Invalid credentials in Authorization header',
          }),
        );
        return;
      }
      if (request.method === 'POST' && url === pathsInfo) {
        const paths: unknown = Reflect.get(Object(JSON.parse(body)), 'paths');
        assert.ok(Array.isArray(paths));
        const found = paths.flatMap((path: unknown) => {
          if (typeof path !== 'string') return [];
          const content = repository.files[path];
          if (content === undefined) return [];
          return [
            {
              type: 'file',
              path,
              oid: gitBlobId(content),
              size: Buffer.byteLength(content),
              lastCommit: {
                id: repository.commit,
                title: 'Upload',
                date: '2026-12-11T00:00:00.000Z',
              },
            },
          ];
        });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(found));
        return;
      }
      const content =
        request.method === 'GET' && url.startsWith(resolve)
          ? repository.files[decodeURIComponent(url.slice(resolve.length))]
          : undefined;
      if (content === undefined) {
        response.writeHead(404, { 'X-Error-Code': 'EntryNotFound' });
        response.end();
        return;
      }
      const bytes = Buffer.from(content);
      const etag = `"${gitBlobId(content)}"`;
      if (request.headers.range === 'bytes=0-0') {
        response.writeHead(206, {
          'Content-Range': `bytes 0-0/${bytes.length}`,
          ETag: etag,
        });
        response.end(bytes.subarray(0, 1));
        return;
      }
      response.writeHead(200, { ETag: etag });
      response.end(bytes);
    })();
  });
  await new Promise<void>((listening) =>
    server.listen(0, '127.0.0.1', listening),
  );
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    },
  };
}

function gitBlobId(content: string): string {
  return hash('sha1', `blob ${Buffer.byteLength(content)}\0${content}`);
}

test('open downloads the file at the commit into the cache folder and gives its bytes', async () => {
  // Arrange
  await using hub = await fakeHub({
    name: 'mteb/scifact',
    commit,
    files: { 'qrels/test.tsv': 'query-id\tcorpus-id\tscore\nq1\td1\t1\n' },
  });
  await using cache = await new TemporaryFiles().directory('fs-hf-cache-');
  const scifact = new HfFileSystem({
    repo: { type: 'dataset', name: 'mteb/scifact' },
    revision: commit,
    cacheDir: cache.path,
    hubUrl: hub.url,
  });

  // Act
  await using file = await scifact.open('qrels/test.tsv');

  // Assert
  assert.equal(
    await file.readFile('utf8'),
    'query-id\tcorpus-id\tscore\nq1\td1\t1\n',
  );
  assert.ok(hub.requests.length > 0);
  for (const request of hub.requests)
    assert.ok(request.includes(`/${commit}`), request);
  assert.equal(
    await readFile(
      join(
        cache.path,
        'datasets--mteb--scifact',
        'snapshots',
        commit,
        'qrels/test.tsv',
      ),
      'utf8',
    ),
    'query-id\tcorpus-id\tscore\nq1\td1\t1\n',
  );
});

test('open of a file that the cache folder holds at the commit sends no request', async () => {
  // Arrange
  await using hub = await fakeHub({
    name: 'mteb/scifact',
    commit,
    files: { 'queries.jsonl': '{"_id":"q1","text":"locks"}\n' },
  });
  await using cache = await new TemporaryFiles().directory('fs-hf-cache-');
  const options = {
    repo: { type: 'dataset', name: 'mteb/scifact' },
    revision: commit,
    cacheDir: cache.path,
    hubUrl: hub.url,
  } as const;
  await (await new HfFileSystem(options).open('queries.jsonl')).close();
  const before = [...hub.requests];

  // Act
  await using file = await new HfFileSystem(options).open('queries.jsonl');

  // Assert
  assert.equal(await file.readFile('utf8'), '{"_id":"q1","text":"locks"}\n');
  assert.deepEqual(hub.requests, before);
});

test('open of a name that the commit does not have rejects with FileNotFoundError, whose cause is the Error of @huggingface/hub', async () => {
  // Arrange
  await using hub = await fakeHub({
    name: 'mteb/scifact',
    commit,
    files: { 'qrels/test.tsv': 'q1\td1\t1\n' },
  });
  await using cache = await new TemporaryFiles().directory('fs-hf-cache-');
  const scifact = new HfFileSystem({
    repo: { type: 'dataset', name: 'mteb/scifact' },
    revision: commit,
    cacheDir: cache.path,
    hubUrl: hub.url,
  });

  // Act
  const opened = scifact.open('qrels/dev.tsv');

  // Assert
  await assert.rejects(opened, (error: unknown) => {
    assert.ok(error instanceof FileNotFoundError);
    assert.equal(error.path, 'qrels/dev.tsv');
    assert.equal(error.root, `hf://datasets/mteb/scifact@${commit}`);
    assert.ok(Error.isError(error.cause));
    assert.equal(error.cause.message, 'cannot get path info for qrels/dev.tsv');
    return true;
  });
});

test('open of a private repository with its token gives the bytes of the file', async () => {
  // Arrange
  await using hub = await fakeHub({
    name: 'owner/private',
    commit,
    files: { 'rows.jsonl': '{"id":1}\n' },
    token: 'hf_granted',
  });
  await using cache = await new TemporaryFiles().directory('fs-hf-cache-');
  const repository = new HfFileSystem({
    repo: { type: 'dataset', name: 'owner/private' },
    revision: commit,
    cacheDir: cache.path,
    accessToken: 'hf_granted',
    hubUrl: hub.url,
  });

  // Act
  await using file = await repository.open('rows.jsonl');

  // Assert
  assert.equal(await file.readFile('utf8'), '{"id":1}\n');
});

test('open with a token that the Hub refuses rejects with the HubApiError of @huggingface/hub as it is', async () => {
  // Arrange
  await using hub = await fakeHub({
    name: 'owner/private',
    commit,
    files: { 'rows.jsonl': '{"id":1}\n' },
    token: 'hf_granted',
  });
  await using cache = await new TemporaryFiles().directory('fs-hf-cache-');
  const repository = new HfFileSystem({
    repo: { type: 'dataset', name: 'owner/private' },
    revision: commit,
    cacheDir: cache.path,
    accessToken: 'hf_refused',
    hubUrl: hub.url,
  });

  // Act
  const opened = repository.open('rows.jsonl');

  // Assert
  await assert.rejects(opened, (error: unknown) => {
    assert.ok(error instanceof HubApiError);
    assert.equal(error.statusCode, 401);
    return true;
  });
});

void test.each(
  [
    ['main'],
    ['v1.0'],
    [commit.slice(1)],
    [`${commit}0`],
    [commit.toUpperCase()],
  ] as const,
  ([revision]) =>
    test(`new HfFileSystem throws a RangeError for the revision ${JSON.stringify(revision)}`, async () => {
      // Arrange
      await using cache = await new TemporaryFiles().directory('fs-hf-cache-');

      // Act
      const make = () =>
        new HfFileSystem({
          repo: { type: 'dataset', name: 'mteb/scifact' },
          revision,
          cacheDir: cache.path,
        });

      // Assert
      assert.throws(make, (error: unknown) => {
        assert.ok(error instanceof RangeError);
        assert.ok(error.message.includes(JSON.stringify(revision)));
        assert.ok(error.message.includes('mteb/scifact'));
        return true;
      });
    }),
);

void test.each(
  [
    ['../queries.jsonl'],
    ['./queries.jsonl'],
    ['qrels//test.tsv'],
    ['qrels/'],
    [''],
  ] as const,
  ([name]) =>
    test(`open of the name ${JSON.stringify(name)} rejects with ERR_INVALID_ARG_VALUE before any request`, async () => {
      // Arrange
      await using hub = await fakeHub({
        name: 'mteb/scifact',
        commit,
        files: { 'queries.jsonl': '{}\n', 'qrels/test.tsv': 'q1\td1\t1\n' },
      });
      await using cache = await new TemporaryFiles().directory('fs-hf-cache-');
      const scifact = new HfFileSystem({
        repo: { type: 'dataset', name: 'mteb/scifact' },
        revision: commit,
        cacheDir: cache.path,
        hubUrl: hub.url,
      });

      // Act
      const opened = scifact.open(name);

      // Assert
      await assert.rejects(opened, (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.equal(Reflect.get(error, 'code'), 'ERR_INVALID_ARG_VALUE');
        return true;
      });
      assert.deepEqual(hub.requests, []);
    }),
);

void test.each(
  [
    [
      { type: 'dataset', name: 'mteb/scifact' },
      `hf://datasets/mteb/scifact@${commit}`,
    ],
    [{ type: 'dataset', name: 'squad' }, `hf://datasets/squad@${commit}`],
    [
      { type: 'model', name: 'BAAI/bge-small-en-v1.5' },
      `hf://BAAI/bge-small-en-v1.5@${commit}`,
    ],
    [{ type: 'model', name: 'gpt2' }, `hf://gpt2@${commit}`],
    [
      { type: 'model', name: 'Foo-BAR_foo.bar123' },
      `hf://Foo-BAR_foo.bar123@${commit}`,
    ],
    [{ type: 'dataset', name: '_' }, `hf://datasets/_@${commit}`],
    [
      { type: 'dataset', name: `${'a'.repeat(96)}/${'b'.repeat(96)}` },
      `hf://datasets/${'a'.repeat(96)}/${'b'.repeat(96)}@${commit}`,
    ],
    [
      { type: 'dataset', name: 'owner.git/name' },
      `hf://datasets/owner.git/name@${commit}`,
    ],
    [
      { type: 'space', name: 'mteb/leaderboard' },
      `hf://spaces/mteb/leaderboard@${commit}`,
    ],
  ] as const satisfies readonly (readonly [
    HfFileSystemOptions['repo'],
    string,
  ])[],
  ([repo, root]) =>
    test(`the root and the snapshot of ${JSON.stringify(repo)} are ${root}, as HfFileSystem of huggingface_hub writes it`, async () => {
      // Arrange
      await using cache = await new TemporaryFiles().directory('fs-hf-cache-');

      // Act
      const repository = new HfFileSystem({
        repo,
        revision: commit,
        cacheDir: cache.path,
      });

      // Assert
      assert.equal(repository.root, root);
      assert.equal(await repository.snapshot(), root);
    }),
);

void test.each(
  [
    [{ type: 'dataset', name: 'mteb/scifact/test' }],
    [{ type: 'model', name: 'BAAI/bge-small-en-v1.5/onnx' }],
    [{ type: 'space', name: 'leaderboard' }],
    [{ type: 'dataset', name: '' }],
    [{ type: 'dataset', name: 'mteb/' }],
    [{ type: 'model', name: '/bge-small-en-v1.5' }],
    [{ type: 'dataset', name: 'mteb/sci fact' }],
    [{ type: 'dataset', name: 'mteb/café' }],
    [{ type: 'dataset', name: 'mteb/-scifact' }],
    [{ type: 'dataset', name: '.scifact' }],
    [{ type: 'dataset', name: 'scifact-' }],
    [{ type: 'dataset', name: 'mteb./scifact' }],
    [{ type: 'dataset', name: 'mteb/sci--fact' }],
    [{ type: 'dataset', name: 'mteb/sci..fact' }],
    [{ type: 'dataset', name: 'owner/..' }],
    [{ type: 'dataset', name: 'a'.repeat(97) }],
    [{ type: 'dataset', name: `${'a'.repeat(97)}/scifact` }],
    [{ type: 'dataset', name: 'mteb/scifact.git' }],
    [{ type: 'dataset', name: 'mteb/scifact\n' }],
  ] as const satisfies readonly (readonly [HfFileSystemOptions['repo']])[],
  ([repo]) =>
    test(`new HfFileSystem throws a RangeError for the ${repo.type} name ${JSON.stringify(repo.name)}`, async () => {
      // Arrange
      await using hub = await fakeHub({
        name: repo.name,
        commit,
        files: { 'queries.jsonl': '{}\n' },
      });
      await using cache = await new TemporaryFiles().directory('fs-hf-cache-');

      // Act
      const make = () =>
        new HfFileSystem({
          repo,
          revision: commit,
          cacheDir: cache.path,
          hubUrl: hub.url,
        });

      // Assert
      assert.throws(make, (error: unknown) => {
        assert.ok(error instanceof RangeError);
        assert.ok(error.message.includes(JSON.stringify(repo.name)));
        return true;
      });
      assert.deepEqual(hub.requests, []);
    }),
);

test('(types) the repo of HfFileSystem is a dataset, a model or a space in the object form: no bucket and no string', () => {
  // Never called: only the type checker reads these.
  const refused = (cacheDir: string) => [
    new HfFileSystem({
      // @ts-expect-error a bucket has no commits
      repo: { type: 'bucket', name: 'mteb/scratch' },
      revision: commit,
      cacheDir,
    }),
    new HfFileSystem({
      // @ts-expect-error a repository is an object of its type and its name
      repo: 'datasets/mteb/scifact',
      revision: commit,
      cacheDir,
    }),
  ];
  void refused;
});
