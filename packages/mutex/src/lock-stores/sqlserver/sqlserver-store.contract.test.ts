import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/sqlserver.ts';

processes(subject, sharing);
