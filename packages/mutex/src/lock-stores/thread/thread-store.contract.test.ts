import { threads } from '../../testing/contract/threads.ts';
import { subject, threadSharing } from '../../testing/subjects/thread.ts';

threads(subject, threadSharing);
