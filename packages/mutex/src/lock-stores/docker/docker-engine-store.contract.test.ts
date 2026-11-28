import { processes } from '../../testing/contract/processes.ts';
import { sharing, subject } from '../../testing/subjects/docker-engine.ts';

processes(subject, sharing);
