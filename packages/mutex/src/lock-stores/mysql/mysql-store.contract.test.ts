import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/mysql.ts';

processes(subject, sharing);
