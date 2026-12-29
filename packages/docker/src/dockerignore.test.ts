import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { contextPaths, matches, readDockerignore } from './dockerignore.ts';

interface PatternCase {
  /** The test of patternmatcher_test.go at v0.6.1: its type and line, or its function. */
  name: string;
  patterns: string[];
  path: string;
  /** What Go's MatchesOrParentMatches gives. */
  excluded: boolean;
}

/** One case of each syntax from patternmatcher_test.go at moby/patternmatcher 5a6d8429a19b (v0.6.1). */
const PATTERN_CASES: PatternCase[] = [
  {
    name: 'matchesTestCase:157',
    patterns: ['a**/*.txt'],
    path: 'a/dir/file.txt',
    excluded: true,
  },
  {
    name: 'matchesTestCase:159',
    patterns: ['a/*.txt'],
    path: 'a/dir/file.txt',
    excluded: false,
  },
  {
    name: 'matchesTestCase:163',
    patterns: ['a[b-d]e'],
    path: 'ace',
    excluded: true,
  },
  {
    name: 'matchesTestCase:164',
    patterns: ['a[b-d]e'],
    path: 'aae',
    excluded: false,
  },
  {
    name: 'matchesTestCase:165',
    patterns: ['a[^b-d]e'],
    path: 'aze',
    excluded: true,
  },
  {
    name: 'matchesTestCase:171',
    patterns: ['abc?def'],
    path: 'abcZdef',
    excluded: true,
  },
  {
    name: 'multiPatternTestCase:190',
    patterns: ['**', '!util/docker/web', 'util/docker/web/foo'],
    path: 'util/docker/web/foo',
    excluded: true,
  },
  {
    name: 'matchesTestCase:197',
    patterns: ['a\\*b'],
    path: 'a*b',
    excluded: true,
  },
  { name: 'matchTest:419', patterns: ['a?b'], path: 'a/b', excluded: false },
];

/** The files of each folder of the tree cases; the Docker CLI ran on each. */
const TREE = [
  'C++/main.cpp',
  'Dockerfile',
  'a+b.txt',
  'abs/path',
  'app.log',
  'bar/y',
  'build/out.js',
  'docs/README.md',
  'docs/guide.md',
  'dot/x',
  'file (1).txt',
  'important.log',
  'node_modules/pkg/index.js',
  'src/a.tmp',
  'src/build/keep.js',
  'src/deep/b.tmp',
  'src/main.test.ts',
  'src/main.ts',
  'src/sub/x.test.ts',
  'util/docker/web/foo',
  'util/other',
];

interface TreeCase {
  name: string;
  dockerignore: string;
  /** The tar entries of the Docker CLI's ReadDockerignore, TrimBuildFilesFromExcludes and TarWithOptions, sorted. */
  sent: string[];
}

const TREE_CASES: TreeCase[] = [
  {
    name: 'A: exclusions, a rooted pattern and **',
    dockerignore: 'node_modules\n*.log\n!important.log\n/build\n**/*.tmp\n',
    sent: [
      '.dockerignore',
      'C++',
      'C++/main.cpp',
      'Dockerfile',
      'a+b.txt',
      'abs',
      'abs/path',
      'bar',
      'bar/y',
      'docs',
      'docs/README.md',
      'docs/guide.md',
      'dot',
      'dot/x',
      'file (1).txt',
      'important.log',
      'src',
      'src/build',
      'src/build/keep.js',
      'src/deep',
      'src/main.test.ts',
      'src/main.ts',
      'src/sub',
      'src/sub/x.test.ts',
      'util',
      'util/docker',
      'util/docker/web',
      'util/docker/web/foo',
      'util/other',
    ],
  },
  {
    name: 'B: * with an exception for a folder',
    dockerignore: '*\n!src\n!Dockerfile\nsrc/**/*.test.ts\n',
    sent: [
      '.dockerignore',
      'Dockerfile',
      'src',
      'src/a.tmp',
      'src/build',
      'src/build/keep.js',
      'src/deep',
      'src/deep/b.tmp',
      'src/main.ts',
      'src/sub',
    ],
  },
  {
    name: 'C: a folder with an exception, a comment, spaces, ./ and ..',
    dockerignore:
      'docs\n!docs/README.md\n# comment\n  /abs/path  \n./dot/x\nfoo/../bar\n',
    sent: [
      '.dockerignore',
      'C++',
      'C++/main.cpp',
      'Dockerfile',
      'a+b.txt',
      'abs',
      'app.log',
      'build',
      'build/out.js',
      'docs/README.md',
      'dot',
      'file (1).txt',
      'important.log',
      'node_modules',
      'node_modules/pkg',
      'node_modules/pkg/index.js',
      'src',
      'src/a.tmp',
      'src/build',
      'src/build/keep.js',
      'src/deep',
      'src/deep/b.tmp',
      'src/main.test.ts',
      'src/main.ts',
      'src/sub',
      'src/sub/x.test.ts',
      'util',
      'util/docker',
      'util/docker/web',
      'util/docker/web/foo',
      'util/other',
    ],
  },
  {
    name: 'D: names with +, ( and )',
    dockerignore: 'C++\nfile (1).txt\na+b.txt\n',
    sent: [
      '.dockerignore',
      'Dockerfile',
      'abs',
      'abs/path',
      'app.log',
      'bar',
      'bar/y',
      'build',
      'build/out.js',
      'docs',
      'docs/README.md',
      'docs/guide.md',
      'dot',
      'dot/x',
      'important.log',
      'node_modules',
      'node_modules/pkg',
      'node_modules/pkg/index.js',
      'src',
      'src/a.tmp',
      'src/build',
      'src/build/keep.js',
      'src/deep',
      'src/deep/b.tmp',
      'src/main.test.ts',
      'src/main.ts',
      'src/sub',
      'src/sub/x.test.ts',
      'util',
      'util/docker',
      'util/docker/web',
      'util/docker/web/foo',
      'util/other',
    ],
  },
  {
    name: 'F: ** with an exception deep in the tree',
    dockerignore: '**\n!util/docker/web\n',
    sent: [
      '.dockerignore',
      'Dockerfile',
      'util/docker/web',
      'util/docker/web/foo',
    ],
  },
];

/** A folder with the files of TREE and a .dockerignore of `dockerignore`. */
async function writeTree(root: string, dockerignore: string): Promise<void> {
  for (const file of TREE) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), `${file}\n`);
  }
  await writeFile(join(root, '.dockerignore'), dockerignore);
}

describe('the .dockerignore rules of the Docker CLI', () => {
  void test.each(PATTERN_CASES, ({ name, patterns, path, excluded }) =>
    test(
      `${name}: ${JSON.stringify(patterns)} and ${JSON.stringify(path)}`,
      {
        skip:
          name === 'matchesTestCase:197' &&
          process.platform === 'win32' &&
          'Go adds this case only off Windows',
      },
      () => {
        // Act
        const actual = matches(path, patterns);

        // Assert
        assert.equal(actual, excluded);
      },
    ),
  );

  test('a folder with no .dockerignore has no patterns', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');

    // Act
    const patterns = await readDockerignore(scratch.path);

    // Assert
    assert.deepEqual(patterns, []);
  });

  void test.each(TREE_CASES, ({ name, dockerignore, sent }) =>
    test(`the context sends what the Docker CLI sends, ${name}`, async () => {
      // Arrange
      await using scratch = await new TemporaryFiles().directory(
        'docker-test-',
      );
      await writeTree(scratch.path, dockerignore);

      // Act
      const paths = await Array.fromAsync(
        contextPaths(scratch.path, 'Dockerfile'),
      );

      // Assert
      assert.deepEqual(paths.toSorted(), sent);
    }),
  );

  test('a pattern that fails to compile stops the context, where Go sends the part it has', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await writeFile(join(scratch.path, 'Dockerfile'), 'FROM scratch\n');
    await writeFile(join(scratch.path, '.dockerignore'), '[z-a]\n');

    // Act
    const paths = Array.fromAsync(contextPaths(scratch.path, 'Dockerfile'));

    // Assert
    await assert.rejects(paths, SyntaxError);
  });

  // Each value is what Go's ignorefile.ReadAll gives for the same bytes.
  void test.each(
    [
      {
        name: 'a line ends at \\n and a \\r before it goes',
        text: 'foo\r\nbar \r\n#c\r\n!baz\r\n\r\n',
        patterns: ['foo', 'bar', '!baz'],
      },
      {
        name: 'a byte order mark at the start goes',
        text: '\u{FEFF}foo\nbar\n',
        patterns: ['foo', 'bar'],
      },
    ],
    ({ name, text, patterns }) =>
      test(`readDockerignore: ${name}`, async () => {
        // Arrange
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        await writeFile(join(scratch.path, '.dockerignore'), text);

        // Act
        const read = await readDockerignore(scratch.path);

        // Assert
        assert.deepEqual(read, patterns);
      }),
  );

  // Each `sent` is the tar entries of the Docker CLI's path for the same folder.
  test('a Dockerfile in an excluded folder is sent, and no other file of the folder', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await mkdir(join(scratch.path, 'sub/dir'), { recursive: true });
    for (const file of [
      'sub/dir/Dockerfile',
      'sub/dir/other',
      'sub/x',
      'keep',
    ]) {
      await writeFile(join(scratch.path, file), `${file}\n`);
    }
    await writeFile(join(scratch.path, '.dockerignore'), 'sub\n');

    // Act
    const paths = await Array.fromAsync(
      contextPaths(scratch.path, 'sub/dir/Dockerfile'),
    );

    // Assert
    assert.deepEqual(paths.toSorted(), [
      '.dockerignore',
      'keep',
      'sub/dir/Dockerfile',
    ]);
  });

  test('a symbolic link to a file or a folder is sent and not followed', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await mkdir(join(scratch.path, 'real'));
    for (const file of ['Dockerfile', 'real/f', 'target']) {
      await writeFile(join(scratch.path, file), `${file}\n`);
    }
    await symlink('target', join(scratch.path, 'link-file'), 'file');
    await symlink('real', join(scratch.path, 'link-dir'), 'dir');
    await writeFile(join(scratch.path, '.dockerignore'), 'real\n');

    // Act
    const paths = await Array.fromAsync(
      contextPaths(scratch.path, 'Dockerfile'),
    );

    // Assert
    assert.deepEqual(paths.toSorted(), [
      '.dockerignore',
      'Dockerfile',
      'link-dir',
      'link-file',
      'target',
    ]);
  });

  test('an empty folder is sent', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await mkdir(join(scratch.path, 'empty'));
    await mkdir(join(scratch.path, 'a/empty'), { recursive: true });
    for (const file of ['Dockerfile', 'a.log']) {
      await writeFile(join(scratch.path, file), `${file}\n`);
    }
    await writeFile(join(scratch.path, '.dockerignore'), '*.log\n');

    // Act
    const paths = await Array.fromAsync(
      contextPaths(scratch.path, 'Dockerfile'),
    );

    // Assert
    assert.deepEqual(paths.toSorted(), [
      '.dockerignore',
      'Dockerfile',
      'a',
      'a/empty',
      'empty',
    ]);
  });
});
