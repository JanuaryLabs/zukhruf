import { lockStore } from '../../testing/contract/lock-store.ts';
import { processes } from '../../testing/contract/processes.ts';
import { threads } from '../../testing/contract/threads.ts';
import {
  sharing,
  subject,
  threadSharing,
} from '../../testing/subjects/ticket-queue-file.ts';

lockStore(subject);
processes(subject, sharing);
threads(subject, threadSharing);
