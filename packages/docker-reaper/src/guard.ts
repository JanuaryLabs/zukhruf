// The program of startGuard(). When stdin ends with no byte, the process that
// started it ended or gave its start up.
import { buffer } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

// Who ends a tree of processes sends these to the guard too.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.on(signal, () => {});

const { positionals } = parseArgs({ allowPositionals: true });
const [host = '', label = ''] = positionals;
const word = await buffer(process.stdin);
if (word.length === 0) {
  // Loaded only here, because almost no guard needs the client of the engine.
  const { removeNeverStarted } = await import('./never-started.ts');
  await removeNeverStarted(host, label);
}
