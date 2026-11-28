import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/postgres.ts';

processes(subject, sharing);
