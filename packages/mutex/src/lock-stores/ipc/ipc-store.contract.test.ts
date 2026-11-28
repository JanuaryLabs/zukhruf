import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/ipc.ts';

processes(subject, sharing);
