import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/mariadb.ts';

processes(subject, sharing);
