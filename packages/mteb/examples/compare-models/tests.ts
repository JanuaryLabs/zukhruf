import { retrievalTests } from '../../src/promptfoo/index.ts';
import { task } from './task.ts';

export default () => retrievalTests(task());
