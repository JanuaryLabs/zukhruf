import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/socket.ts';

processes(subject, sharing);
