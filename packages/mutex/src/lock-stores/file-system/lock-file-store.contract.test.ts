import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/lock-file.ts';

processes(subject, sharing);
