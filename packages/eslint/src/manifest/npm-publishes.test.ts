import assert from 'node:assert/strict';

import Arborist from '@npmcli/arborist';
import packlist from 'npm-packlist';

import { describe, test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { npmPublishes } from './npm-publishes.ts';

/**
 * The files of each package, besides its package.json and its ignore files. One
 * at least stands for each name that npm-packlist puts in or leaves out itself.
 */
const PACKAGE_FILES = [
  'README.md',
  'README.md~',
  'readme',
  'COPYING',
  'COPYING.txt',
  'COPYING.txt~',
  'LICENCE',
  'LICENCE.md',
  'LICENCE.md~',
  'LICENSE',
  'LICENSE.md',
  'LICENSE.md~',
  'CHANGELOG.md',
  'index.js',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  '.npm-extension.cjs',
  '.npm-extension.mjs',
  '.npmrc',
  '.DS_Store',
  '._x',
  'a.orig',
  '.a.swp',
  'npm-debug.log',
  '.lock-wscript',
  '.wafpickle-1',
  '.git/config',
  '.hg/dirstate',
  '.svn/entries',
  'CVS/Root',
  '#notes/a.md',
  'archived-packages/a.js',
  'build/config.gypi',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/index.test.js',
  'dist/spec/a.js',
  'dist/testing/keep.js',
  'dist/testing/pad.js',
  'dist/x.tsbuildinfo',
  'lib/a.js',
  'lib/b.mjs',
  'lib/.git',
  'lib/.hg',
  'lib/.svn',
  'lib/CVS',
  'node_modules/left-pad/index.js',
  'notes/._x/a.md',
  'notes/.DS_Store/a.md',
  'notes/dist/a.md',
  'notes/todo.md',
  'src/.git/config',
  'src/.hidden.ts',
  'src/.npmrc',
  'src/README.md',
  'src/deep/a.js',
  'src/deep/testing/pad.ts',
  'src/index.test.ts',
  'src/index.ts',
  'src/node_modules/x/index.js',
  'src/package.json',
  'src/testing/data.json',
  'src/testing/keep/deep/x.ts',
  'src/testing/keep/keep.ts',
  'src/testing/pad.test.ts',
  'src/testing/pad.ts',
];

/** The npm tree of the package in `path`, as `npm publish` loads it. */
async function npmTree(path: string): Promise<Arborist.Node> {
  const options = {
    path,
    forceActual: true,
    ignoreMissing: true,
    // The package holds both names that npm knows for an extension of itself,
    // and npm refuses to load a package with two.
    ignoreExtension: true,
  };
  return await new Arborist(options).loadActual(options);
}

interface Shape {
  readonly manifest?: Record<string, unknown>;
  /** The ignore files of the package, by path. */
  readonly ignoreFiles?: Record<string, string>;
  /** The ignore files of the npm workspace around the package, by path. */
  readonly above?: Record<string, string>;
}

const SHAPES: [shape: string, Shape][] = [
  ['files with a folder', { manifest: { files: ['src'] } }],
  ['files with slashes', { manifest: { files: ['./src/', '/lib/'] } }],
  [
    'files with doubled slashes',
    { manifest: { files: ['src//testing', 'lib//'] } },
  ],
  ['files with folder/**', { manifest: { files: ['src/**'] } }],
  ['files with folder/*', { manifest: { files: ['src/*'] } }],
  ['files with **/*.ts', { manifest: { files: ['**/*.ts'] } }],
  ['files with folder/**/*.ts', { manifest: { files: ['src/**/*.ts'] } }],
  ['files with *', { manifest: { files: ['*'] } }],
  ['files with **', { manifest: { files: ['**'] } }],
  ['files with a bracket', { manifest: { files: ['lib/[ab].js'] } }],
  [
    'files with braces',
    { manifest: { files: ['src/**/*.{ts,json}', '{lib,dist}/index.*'] } },
  ],
  [
    'files with a slash in braces',
    { manifest: { files: ['{src/testing,lib}/**'] } },
  ],
  [
    'files with two slashes in braces',
    { manifest: { files: ['{src/testing/keep,lib}/**'] } },
  ],
  ['files with an extended glob', { manifest: { files: ['lib/*.@(js|mjs)'] } }],
  ['files with no entry', { manifest: { files: [] } }],
  ['files that is no list', { manifest: { files: 'src' } }],
  ['files that is a glob and no list', { manifest: { files: './src/**' } }],
  ['files that is null', { manifest: { files: null } }],
  ['files that is an empty string', { manifest: { files: '' } }],
  ['files with only a negation', { manifest: { files: ['!src'] } }],
  [
    'files with a negated folder',
    { manifest: { files: ['src', '!src/testing'] } },
  ],
  [
    'files with a folder negated twice',
    { manifest: { files: ['src', '!!src/testing'] } },
  ],
  [
    'files with a negation before its folder',
    { manifest: { files: ['!src/testing', 'src'] } },
  ],
  [
    'files with negated globs',
    {
      manifest: {
        files: [
          'src',
          'dist',
          '!dist/spec/**',
          '!**/*.tsbuildinfo',
          '!**/*.test.*',
        ],
      },
    },
  ],
  [
    'files with a negation without a slash',
    { manifest: { files: ['src', '!testing', '!index.ts'] } },
  ],
  [
    'files with a negated folder, then a folder in it',
    { manifest: { files: ['src', '!src/testing', 'src/testing/keep'] } },
  ],
  [
    'files with a negated folder, then a file in it',
    {
      manifest: { files: ['src', '!src/testing', 'src/testing/keep/keep.ts'] },
    },
  ],
  [
    'files with what npm never publishes',
    {
      manifest: {
        files: [
          '.npmrc',
          'package-lock.json',
          'node_modules',
          'archived-packages',
        ],
      },
    },
  ],
  [
    'files, with ignore files beside it',
    {
      manifest: { files: ['src'] },
      ignoreFiles: { '.npmignore': 'src/testing\n', '.gitignore': 'src\n' },
    },
  ],
  [
    'files with a folder that has its own .npmignore',
    {
      manifest: { files: ['src'] },
      ignoreFiles: { 'src/.npmignore': 'testing\n' },
    },
  ],
  [
    'files with a folder that has its own .gitignore',
    {
      manifest: { files: ['dist'] },
      ignoreFiles: { 'dist/.gitignore': '*\n' },
    },
  ],
  [
    'files with a folder whose .npmignore puts back what files leaves out',
    {
      manifest: { files: ['src', '!src/testing'] },
      ignoreFiles: { 'src/.npmignore': '!testing\n!testing/**\n' },
    },
  ],
  [
    'files with a glob into a folder whose .npmignore puts a file back',
    {
      manifest: { files: ['src/**/*.json'] },
      ignoreFiles: { 'src/.npmignore': '!index.ts\n' },
    },
  ],
  ['no files', {}],
  [
    'no files, with .npmignore',
    { ignoreFiles: { '.npmignore': '# notes\n\nsrc/testing\nnotes/\n' } },
  ],
  [
    'no files, with .gitignore',
    { ignoreFiles: { '.gitignore': 'dist\n*.json\n' } },
  ],
  [
    'no files, with .npmignore and .gitignore',
    {
      ignoreFiles: { '.npmignore': 'src/testing/\n', '.gitignore': 'dist\n' },
    },
  ],
  [
    'no files, with an .npmignore of Windows line ends',
    { ignoreFiles: { '.npmignore': 'src/testing\r\ndist\r\n' } },
  ],
  [
    'no files, with an .npmignore of a comment that is also the path of a file',
    { ignoreFiles: { '.npmignore': '#notes/a.md\n' } },
  ],
  [
    'no files, with an .npmignore of indented lines',
    { ignoreFiles: { '.npmignore': '  src/testing  \n  # dist\n' } },
  ],
  [
    'no files, with .npmignore of a name at any depth',
    { ignoreFiles: { '.npmignore': 'testing\n' } },
  ],
  [
    'no files, with .npmignore of a name at the root only',
    { ignoreFiles: { '.npmignore': '/testing\n/dist\n' } },
  ],
  [
    'no files, with .npmignore of all but some',
    { ignoreFiles: { '.npmignore': '*\n!src\n!src/**\n!lib/*.js\n' } },
  ],
  [
    'no files, with .npmignore of a folder but one file of it',
    {
      ignoreFiles: {
        '.npmignore': 'src/testing\n!src/testing/keep/keep.ts\n',
      },
    },
  ],
  [
    'no files, with .npmignore of folder/* but one file of it',
    { ignoreFiles: { '.npmignore': 'src/testing/*\n!src/testing/pad.ts\n' } },
  ],
  [
    'no files, with .npmignore in upper case and braces',
    { ignoreFiles: { '.npmignore': 'SRC/{TESTING,x}\n*.{MD,json}\nDIST\n' } },
  ],
  [
    'no files, with folder/** in .npmignore, and an .npmignore in the folder that puts a file back',
    {
      ignoreFiles: {
        '.npmignore': 'dist/**\n',
        'dist/.npmignore': '!index.js\n',
      },
    },
  ],
  [
    'no files, with an .npmignore that puts back the folders that npm leaves out',
    {
      ignoreFiles: {
        '.npmignore': '!.git\n!.hg\n!.svn\n!CVS\n!.DS_Store\n!._*\n',
      },
    },
  ],
  [
    'no files, with .gitignore in a subfolder',
    { ignoreFiles: { 'src/.gitignore': 'testing/keep\n/deep\n' } },
  ],
  [
    'no files, with .npmignore and .gitignore in a subfolder',
    {
      ignoreFiles: {
        'src/.npmignore': 'deep\n',
        'src/.gitignore': 'testing\n',
      },
    },
  ],
  [
    'no files, with subfolders that put back what the root leaves out',
    {
      ignoreFiles: {
        '.gitignore': 'pad.ts\ntesting\n',
        'src/.gitignore': '!testing\n',
        'src/testing/.gitignore': '!pad.ts\n',
      },
    },
  ],
  [
    'main, browser and bin outside files',
    {
      manifest: {
        files: ['lib/a.js'],
        main: 'dist/index.js',
        browser: 'src/index.ts',
        bin: { x: './lib/b.mjs', y: 'dist/spec/a.js' },
      },
    },
  ],
  [
    'main with ./ outside files',
    { manifest: { files: ['lib'], main: './dist/index.js' } },
  ],
  [
    'bin as a path outside files',
    { manifest: { files: ['lib'], bin: './dist/index.js' } },
  ],
  [
    'directories.bin outside files',
    { manifest: { files: ['lib'], directories: { bin: './dist' } } },
  ],
  [
    'directories.bin beside a null bin',
    {
      manifest: { files: ['lib'], bin: null, directories: { bin: './dist' } },
    },
  ],
  [
    'main in a folder that .gitignore leaves out',
    {
      manifest: { main: 'dist/index.js' },
      ignoreFiles: { '.gitignore': 'dist\n' },
    },
  ],
  [
    'no files, with an .npmignore in each subfolder that puts back the folders that npm leaves out there',
    {
      ignoreFiles: {
        'notes/.npmignore': '!.DS_Store\n!._*\n',
        'src/.npmignore': '!.git\n',
      },
    },
  ],
  [
    'no files, with an .npmignore of a file as a folder',
    { ignoreFiles: { '.npmignore': 'notes/todo.md/\n' } },
  ],
  [
    'no files, under the ignore files of its workspace',
    { above: { '.gitignore': 'dist\n', 'libs/.npmignore': 'src\n' } },
  ],
];

describe('npmPublishes answers for each file as npm publish with the folder does', () => {
  void test.each(SHAPES, ([shape, { manifest, ignoreFiles, above }]) =>
    test(`a package with ${shape}`, async () => {
      // Arrange
      const packageJson = {
        name: '@fx/greet',
        version: '1.0.0',
        ...manifest,
      };
      const files = {
        ...Object.fromEntries(PACKAGE_FILES.map((path) => [path, '{}\n'])),
        ...ignoreFiles,
        'package.json': JSON.stringify(packageJson),
      };
      await using workspace = await fixtureWorkspace({
        'package.json': JSON.stringify({
          name: 'fx',
          private: true,
          workspaces: ['libs/*'],
        }),
        ...above,
        ...Object.fromEntries(
          Object.entries(files).map(([path, text]) => [
            `libs/greet/${path}`,
            text,
          ]),
        ),
      });
      const root = workspace.path('libs/greet');
      // Given a folder, npm publish names no workspace here, so npm does not
      // take the package for a member and reads no ignore file above it.
      const listed = await packlist(await npmTree(root), { path: root });

      // Act
      const publishes = npmPublishes(packageJson, root);

      // Assert
      assert.deepEqual(
        Object.keys(files).filter(publishes).toSorted(),
        listed.toSorted(),
      );
    }),
  );
});

describe('npmPublishes', () => {
  test('a private package publishes no file', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({});

    // Act
    const publishes = npmPublishes(
      { private: true, files: ['src'], main: 'src/index.ts' },
      workspace.root,
    );

    // Assert
    assert.deepEqual(['package.json', 'src/index.ts'].filter(publishes), []);
  });
});
