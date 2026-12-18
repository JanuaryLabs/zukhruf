// Fails when a package's npm pack leaves out a file that its exports name, so
// a package can never reach npm without a file that only some runner builds,
// such as the Swift helper of @zukhruf/powerd (powerd ADR 0005). The
// @zukhruf/source condition names source files that are never packed, so it
// is left out. Run it as `node packs-every-export.mjs <package root>...`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

function targets(exported) {
  if (typeof exported === 'string') return [exported];
  return Object.entries(exported)
    .filter(([condition]) => condition !== '@zukhruf/source')
    .flatMap(([, value]) => targets(value));
}

const { positionals: roots } = parseArgs({ allowPositionals: true });

let failed = false;
for (const root of roots) {
  const { name, exports } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  );
  // npm 12 keys the result of a pack by the package name.
  const { [name]: pack } = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  const packed = new Set(pack.files.map(({ path }) => path));
  const missing = [...new Set(targets(exports))]
    .map((target) => target.replace(/^\.\//, ''))
    .filter((target) => !packed.has(target));
  if (missing.length === 0) {
    console.log(`${name} packs every file of its exports.`);
    continue;
  }
  console.error(`${name} does not pack ${missing.join(', ')}.`);
  failed = true;
}
process.exit(failed ? 1 : 0);
