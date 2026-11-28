import { lockStore } from '../../testing/contract/lock-store.ts';
import { processes } from '../../testing/contract/processes.ts';
import { leaseLoss } from '../../testing/contract/sessions.ts';
import { threads } from '../../testing/contract/threads.ts';
import {
  partitionable,
  sharing,
  subject,
  threadSharing,
} from '../../testing/subjects/docker-engine.ts';

lockStore(subject);
processes(subject, sharing);
threads(subject, threadSharing);
leaseLoss(subject, partitionable);
