#!/usr/bin/env -S node --conditions=@zukhruf/source
// The source condition runs this workspace's own package from src, so a
// fresh clone can commit before anything is built.
import {
  DependencyChecks,
  DockerfileInstallsFromLockfile,
  Format,
  InstallScriptsReviewed,
  LockfileSync,
  NoNumericPins,
  NoOutsideLinks,
  NpmrcPolicy,
  OneRuntimeCopy,
  Sync,
  WorkflowChecks,
  preCommit,
} from '@zukhruf/git-hooks';

import { PeerDependencies } from '../tools/peer-dependencies/src/peer-dependencies-step.ts';
import { MigrationsTable } from '../tools/readme-table/src/migrations-table-step.ts';
import { PackageGroup } from '../tools/readme-table/src/package-group-step.ts';
import { ReadmeTable } from '../tools/readme-table/src/readme-table-step.ts';

await preCommit([
  new Sync(),
  new Format(),
  new NoNumericPins(),
  new NpmrcPolicy(),
  new LockfileSync(),
  new OneRuntimeCopy(),
  new NoOutsideLinks(),
  new InstallScriptsReviewed(),
  new DockerfileInstallsFromLockfile(),
  new DependencyChecks(),
  new WorkflowChecks(),
  new ReadmeTable(),
  new PackageGroup(),
  new MigrationsTable(),
  new PeerDependencies(),
]);
