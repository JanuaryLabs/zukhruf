import { constants } from 'node:os';

/**
 * The signals that the watcher does not ignore. No process can ignore SIGKILL
 * and SIGSTOP. SIGCONT wakes a frozen watcher. SIGCHLD ends no process, and
 * POSIX does not say whether an ignored one stays ignored through an exec.
 */
const NOT_IGNORED = new Set(['SIGKILL', 'SIGSTOP', 'SIGCONT', 'SIGCHLD']);

/**
 * The real-time signals of Linux, SIGRTMIN to SIGRTMAX of glibc, which Node.js
 * does not name. macOS has none.
 */
const REAL_TIME =
  process.platform === 'linux'
    ? Array.from({ length: 64 - 34 + 1 }, (_, index) => 34 + index)
    : [];

/**
 * Every other signal of this system, by its number: dash does not know the name
 * STKFLT, and bash does not know POLL.
 */
const IGNORED = [
  ...Object.entries(constants.signals)
    .filter(([name]) => !NOT_IGNORED.has(name))
    .map(([, number]) => number),
  ...REAL_TIME,
];

/**
 * The keeper of ADR 0004, run as
 * `/bin/sh -c KEEPER keeper <grace in seconds> <path of sleep, or ''> /usr/bin/env <fix>... <file> <arg>...`,
 * for a run and for a start.
 *
 * The parent starts it detached, so it leads its own process group, and gives
 * it a lifeline at fd 3 that the parent never writes. The keeper starts a
 * watcher that reads fd 3, and then execs the program, so the program leads
 * the group with the pid of the keeper, keeps its stdin and its signals, and
 * its end reaches the parent as itself: an exit code above 128 is that code,
 * not a signal.
 *
 * The watcher starts through a double fork: the subshell that forks it exits
 * at once, so the watcher is a child of init (or of a subreaper), not of the
 * program, and stays in the group of the program. A program that waits for
 * all its children (`waitpid(-1)` until ECHILD, `os.wait()` of Python, a
 * supervisor that ends with its last child) must not see the watcher: the
 * watcher ends only after the program, so that wait would never end. In the
 * nested subshells `$$` still names the keeper shell, which is the program
 * after the exec.
 *
 * The watcher execs a shell of its own, with the pid of the group, the grace
 * and the path of `sleep` as its only arguments: a fork keeps the command
 * line of the keeper, which holds the program and its arguments, so until that
 * exec `ps` and `pgrep -f` find them twice. The keeper waits for it before its
 * own exec, so while the program runs, its arguments are in one process. The
 * wait is the command substitution: the shell reads its pipe until nothing
 * holds the write end. The subshell lets go at its exit, and the watcher when
 * its new shell moves its stdout to /dev/null. Thus the stdout of the watcher is
 * not redirected before the exec: that would end the wait too early. An
 * ignored signal and fd 3 stay through the exec.
 *
 * The watcher gets each signal to the group, also one that the program handles
 * and lives through. So it ignores all that it can (IGNORED), the SIGTERM of a
 * stop too, and so does the `sleep` of the grace. Only the end of fd 3, a
 * SIGKILL or, on Linux, a signal that the C library keeps for itself (32 and
 * 33, on musl also 34) ends it. It does not handle them: in dash, bash and
 * busybox ash a handler ends its `read`, and an exec resets it.
 *
 * At the end of fd 3 it exits when the program is gone: the parent closes its
 * end of fd 3 when the program exits. Else the parent ended, in any way, and the
 * watcher sends SIGTERM to the group, and SIGKILL after the grace. The watcher
 * closes fd 4, the IPC channel of a Node.js program in a run and in a start.
 *
 * The grace is a `sleep` that the parent found on its own PATH, else on the
 * program's, at an absolute path; with neither, the path is empty and the
 * watcher sends SIGKILL right after SIGTERM. The parent finds it because the
 * watcher runs in the environment of the program, which can have no PATH, or
 * one without `sleep`, and a `sleep` that is not found made the grace 0, a
 * SIGKILL at once (#8033). A timer of the parent cannot wait it, because
 * the parent is gone then, and `process.execPath` is no `node` in a
 * single-executable application or in Electron.
 *
 * The keeper assigns no variable. A shell exports each variable that it got from
 * its environment, also with a new value (POSIX XCU 2.5.3), so the program would
 * get the value of the keeper in place of the caller's. The grace and the path of
 * `sleep` stay positional parameters, which no environment holds. The `_` of
 * `read` is in the watcher, not on the way to the program.
 *
 * `/usr/bin/env` makes the last exec, with `-u NAME` for each of
 * SHELL_VARIABLES that the caller did not give, and `NAME=value` for each that
 * the caller gave. So the keeper itself changes no variable of the caller; ADR
 * 0003 lists the others that the shell adds, changes or drops by itself. The
 * shell cannot put them back: the `exec` of bash rewrites SHLVL (an unset SHLVL
 * arrives as 0, a given 7 as 6; probed 2026-11-27). A file whose path holds `=`
 * would be read by env as an assignment.
 *
 * Each line was probed on bash 3.2 as /bin/sh, dash, zsh and busybox ash
 * (2026-11-27 and, for the double fork, 2026-11-28, #6077), but these on bash
 * 5.3 in place of bash 3.2: the command substitution with the `exec >/dev/null`
 * that ends its wait, the list of ignored signals, the `"$1" "$2"` of the
 * watcher, the `shift 2` after its start, and the `sleep` at `$3`. Only
 * `kill -SIG -N` reads the same in all four, and the shell's own job
 * notices ("Killed: 9") go to /dev/null, not to the program. A stop empties the
 * group in 1 to 5 ms, and a program that ignores SIGTERM, whose parent is killed
 * during a stop, ends at the grace.
 */
export const KEEPER = `
kill -0 -$$ 2>/dev/null || { echo 'keeper: start me detached' >&2; exit 126; }
: $( (
  trap '' ${IGNORED.join(' ')}
  exec /bin/sh -c '
    exec >/dev/null
    while read -r _; do :; done <&3
    kill -0 "$1" 2>/dev/null || exit 0
    kill -TERM -"$1"; [ -n "$3" ] && "$3" "$2"; kill -KILL -"$1"
  ' keeper-watcher "$$" "$1" "$2"
) </dev/null 2>/dev/null 4>&- & )
exec 3<&-
shift 2
exec "$@"
`;

/**
 * The variables that the last exec puts back as the caller gave them, or
 * unsets: bash as /bin/sh drops an OLDPWD that is not a folder and loses
 * `_` on the way to the target (a NodeCommand with `env: process.env` lacked
 * both, 2026-11-27). ADR 0003 lists what else the shell changes.
 */
const SHELL_VARIABLES = ['PWD', 'SHLVL', 'OLDPWD', '_'] as const;

/** The operands of `/usr/bin/env` that undo what `sh` adds to `env`. */
export function environmentFixes(
  env: Readonly<Record<string, string>>,
): string[] {
  return [
    ...SHELL_VARIABLES.filter((name) => env[name] === undefined).flatMap(
      (name) => ['-u', name],
    ),
    ...SHELL_VARIABLES.flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [`${name}=${value}`];
    }),
  ];
}
