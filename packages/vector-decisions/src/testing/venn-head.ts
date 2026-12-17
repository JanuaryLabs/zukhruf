import { join } from 'node:path';

// The venn-1 head, which the repository does not ship: the nx target
// venn-head downloads it with the hf CLI, and test-network depends on it.
export const VENN_HEAD = join(import.meta.dirname, '../../.venn-head/assets');
