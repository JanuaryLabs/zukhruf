/**
 * The documentation of a project, which no test reads: read traces of the
 * tests of every repo that uses this package found no read of them (#7104).
 * Only the files of the project root and its docs folder: a README.md deeper
 * in a project can be a test's fixture.
 */
export const documentation = [
  '!{projectRoot}/README.md',
  '!{projectRoot}/CONTEXT.md',
  '!{projectRoot}/CHANGELOG.md',
  '!{projectRoot}/docs/**',
];
