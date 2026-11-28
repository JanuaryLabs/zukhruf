import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/sqlite.ts';

processes(subject, sharing);
