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
 * The keeper of ADR 0004 without its last line, which `Keeper` adds. It runs as
 * `/bin/sh -c <script> keeper <grace in seconds> <path of sleep, or ''> <file> <arg>...`,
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
 * That subshell also checks that the keeper leads its group. With no group of its
 * own, the watcher would signal processes that the keeper did not start.
 *
 * bash defines each function that its environment holds (`BASH_FUNC_kill%%`), and
 * a shell takes a function before any command of that name but a special built-in,
 * such as `exec`, `trap` or `unset` (POSIX XCU 2.9.1.4). So the keeper itself runs
 * only special built-ins, and the subshell unsets the functions of the other names
 * that the script runs, which also takes them from the environment that the
 * watcher gets. In the keeper, that `unset` would take them from the program.
 *
 * The script runs no `[`. bash 3.2, the `/bin/sh` of macOS, takes a function of
 * that name from its environment, but its `unset -f` refuses the name and says so
 * on stderr, which is the stderr of the program (#11170). The watcher tests its
 * `$3` with `case`, a reserved word, which no function replaces (POSIX XCU 2.4).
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
 * The whole script was probed on bash 3.2 as the /bin/sh of macOS, and on dash,
 * bash 5.3, zsh and busybox ash as `sh` on Linux (2026-12-26, #11170). On each, a
 * program that writes nothing to stderr has an empty one. Only `kill -SIG -N`
 * reads the same in all of them, and the shell's own job notices ("Killed: 9") go
 * to /dev/null, not to the program. A stop empties the group in 1 to 5 ms, and a
 * program that ignores SIGTERM, whose parent is killed during a stop, ends at the
 * grace.
 */
const KEEPER = `
case $(
  unset -f kill echo read
  kill -0 -$$ 2>/dev/null || { echo 'keeper: start me detached' >&2; echo no; exit; }
  (
    trap '' ${IGNORED.join(' ')}
    exec /bin/sh -c '
      exec >/dev/null
      while read -r _; do :; done <&3
      kill -0 "$1" 2>/dev/null || exit 0
      kill -TERM -"$1"; case "$3" in ?*) "$3" "$2" ;; esac; kill -KILL -"$1"
    ' keeper-watcher "$$" "$1" "$2"
  ) </dev/null 2>/dev/null 4>&- &
) in no) exit 126 ;; esac
exec 3<&-
shift 2
`;

/**
 * The variables that a shell or the linker reads, sets or drops for itself, which
 * the keeper holds. The value of a held variable is an argument of a process for a
 * moment (see `Keeper`), where every user can read it, so a name is here only
 * when one of these programs reads it, and never by a wide prefix: a name such as
 * `LD_ACCESS_TOKEN` or `BASH_TOKEN` holds a secret.
 *
 * A shell obeys them. bash ends the `read` of the watcher after TMOUT seconds,
 * which stops the program, and with SHELLOPTS=noexec it runs nothing and exits
 * with 0.
 */
const HELD = new Set([
  // "Shell Variables" of bash(1) and the parameters of zshparam(1), those that
  // dash, bash 5.3, zsh or busybox ash changed, dropped, printed about or obeyed.
  // The words of their binaries and libraries hold no other. ENV, BASH_ENV, PS4
  // and CDPATH do nothing to a shell that runs as `sh -c`.
  'ARGV0',
  'BASH',
  'BASHOPTS',
  'BASHPID',
  'BASH_ARGV0',
  'BASH_COMMAND',
  'BASH_COMPAT',
  'BASH_EXECUTION_STRING',
  'BASH_MONOSECONDS',
  'BASH_SUBSHELL',
  'BASH_VERSINFO',
  'BASH_VERSION',
  'BASH_XTRACEFD',
  'COMP_WORDBREAKS',
  'CPUTYPE',
  'EPOCHREALTIME',
  'EPOCHSECONDS',
  'HISTCMD',
  'IFS',
  'LC_ALL',
  'LINENO',
  'MACHTYPE',
  'OLDPWD',
  'OPTERR',
  'OPTIND',
  'OSTYPE',
  'POSIXLY_CORRECT',
  'PPID',
  'PS1',
  'PS2',
  'PWD',
  'RANDOM',
  'SHELLOPTS',
  'SHLVL',
  'SRANDOM',
  'TMOUT',
  'TTY',
  'VENDOR',
  'ZSH_ARGZERO',
  'ZSH_EXECUTION_STRING',
  'ZSH_NAME',
  'ZSH_PATCHLEVEL',
  'ZSH_VERSION',
  '_',
  'signals',
  // The shells find no command of the keeper on it. But envfs, which can give NixOS
  // its `/usr/bin/env`, finds the file on the PATH of the process that opens it.
  'PATH',
  // ld.so(8), without LD_POINTER_GUARD, which no glibc that runs Node.js reads.
  // The linker of musl reads two of them, LD_LIBRARY_PATH and LD_PRELOAD.
  'LD_ASSUME_KERNEL',
  'LD_AUDIT',
  'LD_BIND_NOT',
  'LD_BIND_NOW',
  'LD_DEBUG',
  'LD_DEBUG_OUTPUT',
  'LD_DYNAMIC_WEAK',
  'LD_HWCAP_MASK',
  'LD_LIBRARY_PATH',
  'LD_ORIGIN_PATH',
  'LD_PREFER_MAP_32BIT_EXEC',
  'LD_PRELOAD',
  'LD_PROFILE',
  'LD_PROFILE_OUTPUT',
  'LD_SHOW_AUXV',
  'LD_TRACE_LOADED_OBJECTS',
  'LD_TRACE_PRELINKING',
  'LD_USE_LOAD_BIAS',
  'LD_VERBOSE',
  'LD_WARN',
  // The linker of glibc reads its tunables from these too: mallopt(3).
  'GLIBC_TUNABLES',
  'MALLOC_ARENA_MAX',
  'MALLOC_ARENA_TEST',
  'MALLOC_CHECK_',
  'MALLOC_MMAP_MAX_',
  'MALLOC_MMAP_THRESHOLD_',
  'MALLOC_PERTURB_',
  'MALLOC_TOP_PAD_',
  'MALLOC_TRIM_THRESHOLD_',
]);

/**
 * What the linker of macOS reads. A prefix, because dyld itself takes the family
 * by its prefix: it deletes each `DYLD_` name when it starts a restricted program
 * (DyldProcessConfig.cpp).
 */
const READ_BY_DYLD = /^DYLD_\w*$/;

/**
 * What the shell adds to the environment of its children, LOGNAME by zsh.
 * NODE_V8_COVERAGE is not here: Node.js adds it to each child when this process
 * has it, and without it a coverage run loses the coverage of its children.
 */
const ADDED = ['PWD', 'SHLVL', 'OLDPWD', '_', 'LOGNAME'];

/**
 * How the keeper starts a program with the environment `env`, so that no
 * variable of it with a shell name changes what the shell does, and the program
 * gets each of them as the caller gave it (ADR 0003).
 *
 * The shell does not get a variable that it reads. It gets the text
 * `NAME=value` in a carrier, `KEEPER_<n>` with a number that no variable of the
 * caller has, and the last line of the script gives the text to `/usr/bin/env`,
 * which unsets the carriers and what the shell added, sets the
 * variables, and execs the program. The shell cannot do this itself: the `exec` of
 * bash rewrites SHLVL (an unset SHLVL arrives as 0, a given 7 as 6; probed
 * 2026-11-27). Only numbers and fixed names are in the script, no text of the
 * caller. `-i` in place of `-u` would drop the NODE_CHANNEL_FD of an IPC channel.
 */
export class Keeper {
  /** The argument of `/bin/sh -c`. */
  readonly script: string;
  /** The environment that the shell starts with. */
  readonly env: Readonly<Record<string, string>>;

  constructor(env: Readonly<Record<string, string>>) {
    const { held = [], plain = [] } = Object.groupBy(
      Object.entries(env),
      ([name]) =>
        HELD.has(name) || READ_BY_DYLD.test(name) ? 'held' : 'plain',
    );
    let next = 0;
    const carried = held.map(([name, value]) => {
      while (Object.hasOwn(env, `KEEPER_${next}`)) next += 1;
      const carrier = `KEEPER_${next}`;
      next += 1;
      return [carrier, `${name}=${value}`] as const;
    });
    this.env = Object.fromEntries([...plain, ...carried]);
    const operands = [
      ...ADDED.filter((name) => env[name] === undefined).map(
        (name) => `-u ${name}`,
      ),
      ...carried.map(([carrier]) => `-u ${carrier}`),
      ...carried.map(([carrier]) => `"$${carrier}"`),
    ];
    this.script = `${KEEPER}exec /usr/bin/env ${operands.join(' ')} "$@"\n`;
  }
}
