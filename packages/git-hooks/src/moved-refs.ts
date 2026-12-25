import { gitIn } from './git.ts';
import { absent, readRefLines } from './ref-update.ts';

// The local refs of a push that no longer name the object that git gave the
// hook. For a remote helper, such as the one of https, git reads the ref again
// after the hook, so the push would send what it names then (ADR 0002). One
// git process reads every ref: with a process for each one, the first ref could
// move unseen for as long as the others take. A name is bytes to git, in any
// encoding: Latin-1 keeps each byte.
export async function movedRefs(
  root: string,
  environment: NodeJS.ProcessEnv,
  input: Buffer,
): Promise<readonly string[]> {
  const sent = readRefLines(input.toString('latin1')).filter(
    ({ localSha }) => !absent.test(localSha),
  );
  const names = sent.map(({ localRef }) => `${localRef}\n`).join('');
  // A name that is gone gives a line of another form, so it counts as moved.
  const objects = (
    await gitIn(
      root,
      environment,
      Buffer.from(names, 'latin1'),
    )('cat-file', '--batch-check=%(objectname)')
  ).split('\n');
  const moved = sent.filter(({ localSha }, line) => objects[line] !== localSha);
  return [
    ...new Set(
      moved.map(({ localRef }) => Buffer.from(localRef, 'latin1').toString()),
    ),
  ];
}
