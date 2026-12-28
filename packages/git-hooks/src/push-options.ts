import { basename } from 'node:path';

// The options of `git push` that change nothing about which object goes to
// which ref, or that the ref lines of the hook already hold, such as --tags.
// A push with only these can be sent again by its shas. This is a list of what
// is allowed, because `git push --dry-run` runs the hook and gives it no sign,
// and git also takes it as `--dry` and `-qn`.
const repeatable = new Set([
  ...['-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress'],
  ...['--porcelain', '-u', '--set-upstream', '--thin', '--no-thin'],
  ...['--tags', '--follow-tags', '--all', '--branches'],
  ...['-4', '--ipv4', '-6', '--ipv6'],
]);

// ps of Linux cuts a line of arguments at 128 KiB and says nothing, so an
// option at the end, such as --dry-run, could be missing. A push that a person
// or an agent writes is far shorter than this.
const longestArguments = 4096;

// Whether `git push` runs the hook whose parent is the process `pid`, with only
// options that allow to send the push again. `processes` is what
// `ps -A -ww -o pid=,ppid=,args=` prints.
//
// Git gives the hook the name and the URL of the remote as its arguments, and a
// hook manager such as husky passes them on. So a process above the hook whose
// arguments end with these two is a part of the hook, and the first other one
// must be the push. Without this rule, a hook that a person starts by hand
// below a `git push` of another repo would take that push for its own.
export function isRepeatablePush(
  processes: string,
  pid: number,
  remote: { readonly name: string; readonly url: string },
): boolean {
  const table = new Map(
    processes.split('\n').map((line) => {
      const [, id, parent, args = ''] =
        /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line) ?? [];
      return [Number(id), { parent: Number(parent), args }] as const;
    }),
  );
  let entry = table.get(pid);
  while (entry !== undefined && entry.args.length <= longestArguments) {
    const [program = '', ...words] = entry.args.split(/\s+/);
    const name = basename(program);
    // `git hook run` also ends with the arguments of the hook, but it is no
    // push. With it, a hook runs every hook again, and two hooks would else ask
    // each other without an end.
    if (name === 'git' || name === 'git-push')
      return allowed(name === 'git' ? pushArguments(words) : words);
    if (!entry.args.endsWith(` ${remote.name} ${remote.url}`)) return false;
    // The table is no snapshot, so a pid that was used again could close a loop.
    table.delete(pid);
    pid = entry.parent;
    entry = table.get(pid);
  }
  return false;
}

function allowed(options: readonly string[] | undefined): boolean {
  return (
    options?.every((word) => !word.startsWith('-') || repeatable.has(word)) ??
    false
  );
}

// The words after `git push`, or undefined for another command of git. ps does
// not quote, so a value of -c or -C that holds a space hides the command, and
// the answer is then undefined too.
function pushArguments(words: readonly string[]): string[] | undefined {
  let at = 0;
  while (words[at]?.startsWith('-'))
    at += words[at] === '-c' || words[at] === '-C' ? 2 : 1;
  return words[at] === 'push' ? words.slice(at + 1) : undefined;
}
