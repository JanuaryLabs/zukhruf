import { type Machine, ROOT, type WrittenFile } from './machine.ts';

/** What systemd says about a unit file. */
interface Verdict {
  name: string;
  /** Each message of `systemd-analyze verify` about a line of the file, and about one of a drop-in with the name of the drop-in before it. */
  says: string[];
  /** The `LoadState` of `systemctl show`. */
  state: string | undefined;
}

/** Asks systemd about files that are there, in one call. Not for a template: `show` finds no unit of its name. */
export async function verdicts(
  machine: Machine,
  files: readonly WrittenFile[],
): Promise<Verdict[]> {
  const { output } = await machine.exec({
    Cmd: [
      'sh',
      '-c',
      'cd /etc/systemd/system && systemd-analyze --man=no verify -- "$@"; systemctl show -p Id,LoadState -- "$@"',
      'sh',
      ...files.map(({ name }) => name),
    ],
    ...ROOT,
  });
  // A message about a line of a file starts with the path of the file.
  const lines = output
    .split('\n')
    .map((line) => line.replace('/etc/systemd/system/', ''));
  return files.map(({ name }) => ({
    name,
    says: lines.flatMap((line) => {
      if (line.startsWith(`${name}:`))
        return [line.slice(name.length + 1).trimStart()];
      const folder = `${name}.d/`;
      return line.startsWith(folder) ? [line.slice(folder.length)] : [];
    }),
    state: lines[lines.indexOf(`Id=${name}`) + 1]?.replace('LoadState=', ''),
  }));
}
