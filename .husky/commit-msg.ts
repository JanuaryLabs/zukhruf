#!/usr/bin/env -S node --conditions=@zukhruf/source
// The source condition runs this workspace's own package from src, so a
// fresh clone can commit before anything is built.
import {
  ConsumerItems,
  FixTest,
  NoAttributionTrailer,
  NoBreakingChange,
  NxReleaseScope,
  ReleaseType,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new NxReleaseScope(),
  new NoBreakingChange(),
  new NoAttributionTrailer(),
  new ReleaseType(),
  new FixTest(),
  new ConsumerItems(),
]);
