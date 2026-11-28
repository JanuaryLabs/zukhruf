import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/ticket-queue-file.ts';

processes(subject, sharing);
