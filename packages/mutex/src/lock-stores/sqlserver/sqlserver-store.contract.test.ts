import { processes } from '../../testing/contract/processes.ts';
import { threads } from '../../testing/contract/threads.ts';
import {
  sharing,
  subject,
  threadSharing,
} from '../../testing/subjects/sqlserver.ts';

processes(subject, sharing);
threads(subject, threadSharing);
