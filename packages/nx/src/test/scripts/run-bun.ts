// The target test-bun of `@zukhruf/nx/test` runs this in the project root:
// `node run-bun.js <flags> --selection=<path>… <forwarded words>`, and it runs
// `bun test <flags> <files>`. A forwarded word that names test files narrows
// the run as it narrows `run.ts` (ADR 0041). Node starts it and not Bun: a
// `bun <script>` loads the project's `.env.local` and `.env.development` and
// the `preload` of its bunfig.toml, and `bun test` would get those variables.
import { isAbsolute } from 'node:path';

import { Command } from '@zukhruf/process';

import { runWords } from '../test-file.ts';

const { others, files } = runWords(process.argv.slice(2));
// Without `./`, Bun takes a word as a part of any path: `src/a.test.ts` also
// runs `fixtures/inner/src/a.test.ts`.
const paths = files.map((file) =>
  isAbsolute(file) || /^\.{1,2}\//.test(file) ? file : `./${file}`,
);

const bun = await new Command('bun', ['test', ...others, ...paths], {
  env: process.env,
  clock: globalThis,
}).start({ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });

// This process passes no signal on: it ends by the signal, and the keeper of
// start() then sends Bun a SIGTERM, at which Bun ends its workers. Each worker
// leads a process group of its own, and Bun does not handle SIGHUP, so a SIGHUP
// that is passed on leaves the programs of the tests running (ADR 0041).
const end = await bun.ended;
if (end.signal === undefined) {
  process.exitCode = end.exitCode;
} else {
  process.kill(process.pid, end.signal);
}
