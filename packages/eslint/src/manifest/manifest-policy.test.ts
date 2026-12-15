import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ProjectGraph, ProjectGraphProjectNode } from '@nx/devkit';

import { manifestPolicy } from './manifest-policy.ts';

const library = (name: string, root: string): ProjectGraphProjectNode => ({
  type: 'lib',
  name,
  data: { root, projectType: 'library' },
});

test('an unbundled project checks only its own imports, and leaves out no dependency', () => {
  // Arrange
  const greet = library('greet', 'libs/greet');
  const graph: ProjectGraph = {
    nodes: { [greet.name]: greet },
    dependencies: { [greet.name]: [] },
  };

  // Act
  const policy = manifestPolicy(graph, greet);

  // Assert
  assert.equal(policy.includeTransitiveDependencies, false);
  assert.deepEqual(policy.ignoredDependencies, []);
  assert.equal(policy.checkObsoleteDependencies, false);
});
