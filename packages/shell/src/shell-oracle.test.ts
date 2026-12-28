import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { test } from '@zukhruf/parameterized-test';

import { type Reached, ShellParser } from './index.ts';
import {
  type OracleStart,
  type RealPrograms,
  type RealShellName,
  VARIANT_OF,
  findPrograms,
  findShell,
  runIn,
  unexplained,
  walkStart,
} from './testing/real-shells.ts';

// The expected facts of each row come from the real shells, not from the row (ADR 0015): the
// test runs the line in bash, zsh or dash with a stub on PATH for each program, and fails
// where the shell started a program that no command of the walk explains.

const SH_SYNTAX = await WebAssembly.compile(
  await readFile(fileURLToPath(import.meta.resolve('sh-syntax/main.wasm'))),
);

// As mvdan/sh's REQUIRE_SHELLS: a machine that must run every shell fails where one is missing.
const REQUIRE_SHELLS = process.env['REQUIRE_SHELLS'] === '1';

// Skips a test whose shell or real program this machine lacks, or fails it under REQUIRE_SHELLS.
function skip(t: TestContext, reason: string): void {
  if (REQUIRE_SHELLS) assert.fail(reason);
  t.skip(reason);
}

async function walked(
  line: string,
  shell: RealShellName,
  start: OracleStart,
): Promise<Reached[]> {
  const parser = new ShellParser(SH_SYNTAX);
  return Array.fromAsync(
    parser.parse(line, VARIANT_OF[shell]).walk(walkStart(start)),
  );
}

// The line of each finding the reviews of the walk confirmed against bash (#9189), with the
// start its repro needs and the wrappers that run for real. sudo, su, ssh and chroot stay
// stubs (ADR 0015).
const BASH_ROWS: readonly (readonly [string, OracleStart, RealPrograms?])[] = [
  ['exit() { a; }; exit; git push', {}],
  ['enable -n exit; exit; git push', {}],
  ["eval(){ :; }; set -o posix; eval 'cd /tmp'; git status", {}],
  ["eval(){ :; }; set -o posix; eval 'cd /tmp' && git status", {}],
  [
    "eval(){ :; }; if a; then set -o posix; fi; eval 'cd /tmp' && git status",
    {},
  ],
  [
    "eval(){ :; }; if no; then set -o posix; fi; eval 'cd /tmp' && git status",
    { failing: ['no'] },
  ],
  [
    "eval(){ :; }; enable -n eval; set -o posix; eval 'cd /tmp' && git status",
    {},
  ],
  ['cd(){ :; }; set -o posix; cd /tmp && git status', {}],
  ["trap(){ :; }; set -o posix; trap 'git push' EXIT; a", {}],
  ["sh -c 'set +o posix; eval() { git push; }; eval ls'", {}],
  ["eval(){ :; }; x=git; set -o posix < nofile; eval 'x=a'; $x push", {}],
  [
    "eval(){ :; }; x=git; export POSIXLY_CORRECT=1 > /nonexistent/f; eval 'x=a'; $x push",
    {},
  ],
  ["eval(){ :; }; x=git; read POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push", {}],
  [
    "eval(){ :; }; x=git; read -a POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; mapfile POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; readarray POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; getopts a POSIXLY_CORRECT -a; eval 'x=a'; $x push",
    {},
  ],
  ["eval(){ :; }; x=git; printf -v POSIXLY_CORRECT 1; eval 'x=a'; $x push", {}],
  [
    "eval(){ :; }; x=git; printf -v POSIXLY_CORRECT[0] 1; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; (( POSIXLY_CORRECT[0] = 1 )); eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; declare -n r=POSIXLY_CORRECT; (( r = 1 )); eval 'x=a'; $x push",
    {},
  ],
  ["eval(){ :; }; x=git; : ${POSIXLY_CORRECT[0]:=1}; eval 'x=a'; $x push", {}],
  [
    "eval(){ :; }; x=git; set -o posix; mapfile POSIXLY_CORRECT <<< 1; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; readonly POSIXLY_CORRECT; set -o posix; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; readonly POSIXLY_CORRECT; export POSIXLY_CORRECT=1; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; readonly POSIXLY_CORRECT; declare POSIXLY_CORRECT=1; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; readonly POSIXLY_CORRECT; for POSIXLY_CORRECT in 1; do :; done; eval 'x=a'; $x push",
    {},
  ],
  ["eval(){ :; }; x=git; export -z POSIXLY_CORRECT=1; eval 'x=a'; $x push", {}],
  [
    "eval(){ :; }; x=git; export 'POSIXLY_CORRECT[0]=1'; eval 'x=a'; $x push",
    {},
  ],
  [
    "eval(){ :; }; x=git; declare -n r=POSIXLY_CORRECT; for r in 1; do :; done; eval 'x=a'; $x push",
    {},
  ],
  ['mapfile POSIXLY_CORRECT <<< 1; x=git; x=a :; $x push', {}],
  ['(( POSIXLY_CORRECT[0] = 1 )); x=git; x=a :; $x push', {}],
  ['declare -n r=POSIXLY_CORRECT; (( r = 1 )); x=git; x=a :; $x push', {}],
  [': ${POSIXLY_CORRECT[0]:=1}; x=git; x=a :; $x push', {}],
  ['set -o posix; mapfile POSIXLY_CORRECT <<< 1; x=git; x=a :; $x push', {}],
  ['source(){ x=git; }; x=a; set -o posix; source /dev/null; $x push', {}],
  ['function export { x=git; }; x=a; set -o posix; export y=1; $x push', {}],
  [
    'function readonly { x=git; }; x=a; set -o posix; readonly y=1; $x push',
    {},
  ],
  ['exit 99999999999999999999; git push', {}],
  ['trap "git push" EXIT; trap a SIGEXIT; b', {}],
  [
    'shopt -s expand_aliases\nif a; then f() { alias g=rm; }; else f() { alias g=git; }; fi; f\ng push',
    {},
  ],
  ['x=git; if a; then f() { x=rm; }; else f() { y=1; }; fi; f; $x push', {}],
  ['f() { trap "git push" EXIT; }; trap - EXIT; f', {}],
  [
    'if no; then declare -i n; fi; n=" 5"; cd "d$n"; git push',
    { folders: ['d 5', 'd5'], failing: ['no'] },
  ],
  ['cd nowhere || git push', {}],
  ['sudo(){ git push; }; sudo ls', {}],
  ['f(){ $x push; }; x=ls; x=git f', {}],
  ['cd(){ :; }; if false; then cd=1; fi; unset cd; cd /tmp; git push', {}],
  ['set -a; f(){ git push; }; bash -c f', {}],
  ['x=ls; local x=git; $x push', {}],
  ['x=ls; n=x; declare "$n=git"; $x push', {}],
  ['x="cd /tmp"; eval "$x$y"; git push', {}],
  ['export "$n"; gx c', { environment: { n: 'G=/x' }, variables: ['G'] }],
  ['[ -n "$A" ] && export G=1; bash -c "G=/x; gx c"', { variables: ['G'] }],
  [
    'export G; read "$n" <<< /x; gx c',
    { environment: { n: 'G' }, variables: ['G'] },
  ],
  ['f(){ local -x G=2; gx c; }; f', { variables: ['G'] }],
  ['export G=1; f(){ local G=2; unset G; gx c; }; f', { variables: ['G'] }],
  ['f(){ local G=2; declare -gx G=3; }; f; gx c', { variables: ['G'] }],
  ['bash -a -c "G=1; gx c"', { variables: ['G'] }],
  ['shopt -s lastpipe; echo | export G=1; gx c', { variables: ['G'] }],
  [
    'f(){ :; }; [ -n "$A" ] && f(){ echo; }; export -f f; gx c',
    { variables: ['BASH_FUNC_f%%'] },
  ],
  ['gx c', { environment: { IFS: ':' }, variables: ['IFS'] }],
  ['npm exec --json=git push', {}, { npm: 'npm 12' }],
  ["x='--yes git'; npx $x push", {}, { npx: 'npm 12' }],
  [
    'npm exec git push $y --force',
    { environment: { y: '--' } },
    { npm: 'npm 12' },
  ],
  ["printf 'git push\\n' | npx", {}, { npx: 'npm 12' }],
  ['npm exec --script-shell=./evil tsc a', {}, { npm: 'npm 12' }],
  ["npm_config_call='git push' npx", {}, { npx: 'npm 12' }],
  ['cd ws/a/deep && npx tsc', { folders: ['ws/a/deep'] }, { npx: 'npm 12' }],
  ['npm $sub git push', { environment: { sub: 'exec' } }, { npm: 'npm 12' }],
  ['sudo chroot --skip-chdir / git push', {}],
  ["su root x -c 'git push'", {}],
  ["ssh host -o ProxyCommand='git proxy' ls", {}],
  ["ssh -o RemoteCommand='git push' host", {}],
  ['sudo FOO=1 -u root git push', {}],
  ['export FOO=1; sudo git push', { variables: ['FOO'] }],
  ["su -fl root -c 'git push'", {}],
  ["su root -- -c 'git push'", {}],
  ["watch -x git commit -m 'a b'", {}, { watch: 'procps-ng' }],
  ['timeout 1e1 git push', {}, { timeout: 'GNU coreutils' }],
  [
    'export FOO=1; printf FOO > f; env -u "$(cat f)" git push',
    { variables: ['FOO'] },
  ],
  ['ssh -F ./cfg host ls', {}],
  // A continue or a break in the test of a loop (#10628).
  ['x=a; while break; do x=git; break; done; $x push', {}],
  [
    'x=a; while { $x push; [ $x = git ] && break; x=git; continue; }; do break; done',
    {},
  ],
  ['x=a; while { f && break; x=git; }; do break; done; $x push', {}],
  [
    'x=git; for i in 1 2; do until continue 2; do x=a; done; x=a; done; $x push',
    {},
  ],
  ['until continue; do a; done; git push', {}],
  ['while ! continue; do a; done; git push', {}],
  ['while break; do a; done; git push', {}],
  ['while ! break; do a; done; git push', {}],
  ['for i in 1 2; do until continue; do a; done; b; done; git push', {}],
  ['until until continue 2; do a; done; do b; done; git push', {}],
  ['while while ! break 2; do a; done; do b; done; git push', {}],
  ['for i in 1 2; do until continue 2; do a; done; b; done; git push', {}],
  ['for i in 1 2; do while break 2; do a; done; b; done; git push', {}],
  ['g() { continue; }; until g; do a; break; done; git push', {}],
  ['x=a; while [ $x = a ]; do x=git; continue; b; done; git push', {}],
  ['until false; do break; done; git push', {}],
  ['until break; do a; done; git push', {}],
  ['until ! break; do a; done; git push', {}],
  ['for i in 1 2; do while ! continue 2; do a; done; b; done; git push', {}],
  ['until continue; false; do a; done; git push', {}],
  ['until eval continue; do a; done; git push', {}],
  ['set -e; until continue; do a; done; git push', {}],
];

// A redirection that fails, by the command it stands on, by where that statement stands and
// by how it fails, and one that opens. bash does not run the command of the ones that fail
// (bash(1) REDIRECTION; #10158).
const REDIRECTION_ROWS: readonly (readonly [string, OracleStart])[] = [
  ["x=git; eval 'x=a' < nofile; $x push", {}],
  ['x=git; export x=a < nofile; $x push', {}],
  ['x=git; read x < nofile; $x push', {}],
  ['x=git; f() { x=a; }; f < nofile; $x push', {}],
  ['x=git; f() { x=a; } < nofile; f; $x push', {}],
  ['x=git; x=a < nofile; $x push', {}],
  ['x=git; { x=a; } < nofile; $x push', {}],
  ['x=git; ( x=a; $x pull ) < nofile; $x push', {}],
  ['x=git; if :; then x=a; fi < nofile; $x push', {}],
  ['x=git; for i in 1; do x=a; done < nofile; $x push', {}],
  ['x=git; case a in a) x=a;; esac < nofile; $x push', {}],
  ['x=0; (( x = 5 )) < nofile; ls $x', {}],
  ['x=0; let x=5 < nofile; ls $x', {}],
  ['x=git; time export x=a < nofile; $x push', {}],
  ['f() { git push; }; { f() { a; }; } < nofile; f', {}],
  ['f() { git push; }; unset -f f < nofile; f', {}],
  ['cd dir < nofile; git push', { folders: ['dir'] }],
  ['exec < nofile; git push', {}],
  ['exec ls < nofile; git push', {}],
  ['exit < nofile; git push', {}],
  ['f() { return < nofile; git push; }; f', {}],
  ['for i in 1 2; do break < nofile; git push; done', {}],
  ['for i in 1 2; do continue < nofile; git push; done', {}],
  ["trap 'git push' EXIT; trap - EXIT < nofile", {}],
  ['x=git; export x=a < nofile || $x push', {}],
  ['x=git; export x=a < nofile && $x pull; $x push', {}],
  ['x=git; ! export x=a < nofile && $x push', {}],
  ['! { exit; } > nofolder/f || git push', {}],
  ['! if exit; then :; fi > nofolder/f || git push', {}],
  ['! while exit; do :; done > nofolder/f || git push', {}],
  ['! for i in 1; do exit; done > nofolder/f || git push', {}],
  ['f() { ! { return; } > nofolder/f || git push; }; f', {}],
  ['for i in 1; do ! { break; } > nofolder/f || git push; done', {}],
  ['for i in 1; do ! { continue; } > nofolder/f || git push; done', {}],
  ['x=git; ! { exit; } > nofolder/f && x=a; $x push', {}],
  ['x=a; if ! { exit; } > nofolder/f; then x=git; fi; $x push', {}],
  ['x=a; ! { x=git; } > nofolder/f || $x push', {}],
  ['{ exit; } > nofolder/f || git push', {}],
  ['! { exit; } > nofolder/f; git push', {}],
  ['g() { exit; }; ! g > nofolder/f && git push', {}],
  ['! ( exit ) > nofolder/f || git push', {}],
  ['! [[ -n "" ]] > nofolder/f || git push', {}],
  ['if ! [[ -n "" ]] > nofolder/f; then :; else git push; fi', {}],
  ['x=a; if ! [[ -n "" ]] > nofolder/f; then x=git; fi; $x push', {}],
  ['x=git; [[ -n "" ]] > nofolder/f && x=a; $x push', {}],
  ['x=a; until { continue; } > f; do x=git; break; done; $x push', {}],
  ['x=git; until { continue; } > f; do x=a; break; done; $x push', {}],
  ['until { continue; } > f; do a; done; git push', {}],
  ['while { continue; } > nofolder/f; do a; done; git push', {}],
  ['until { continue; } > nofolder/f; do a; break; done; git push', {}],
  ['while ! { continue; } > nofolder/f; do a; break; done; git push', {}],
  ['x=a; until { continue; } > nofolder/f; do x=git; break; done; $x push', {}],
  ['x=a; until { break; } > nofolder/f; do x=git; break; done; $x push', {}],
  ['x=git; if export x=a < nofile; then :; else $x push; fi', {}],
  ['x=git; until export x=a < nofile; do $x push; break; done', {}],
  ['x=git; for i in 1 2; do $x push; export x=a < nofile; done', {}],
  ['x=git; ( export x=a < nofile; $x push )', {}],
  ['x=git; { export x=a < nofile; $x push; }', {}],
  ['x=git; : | export x=a < nofile; $x push', {}],
  ['x=git; shopt -s lastpipe; : | export x=a < nofile; $x push', {}],
  ["x=git; trap '$x push' EXIT; set -e; export x=a < nofile; x=a", {}],
  ["x=a; trap '$x push' EXIT; set -e; x=git < nofile; x=a", {}],
  ["x=git; trap '$x push' EXIT; set -o posix; eval x=a < nofile; x=a", {}],
  ['sh -c \'x=git; trap "\\$x push" EXIT; eval x=a < nofile; x=a\'', {}],
  ['x=; exit ${x:=git} < nofile; $x push', {}],
  ['x=; exit ${x:=git} < nofile || $x push', {}],
  ['x=git; export x=a > nofolder/f; $x push', {}],
  ['x=git; export x=a > dir; $x push', { folders: ['dir'] }],
  ['x=git; export x=a >&7; $x push', {}],
  ['x=git; exec 1>&-; export x=a 2>&1; $x push', {}],
  ['x=git; : > made; set -C; export x=a > made; $x push', {}],
  ['x=git; export x=a < "$unset"; $x push', {}],
  ['x=git; readonly fd; export x=a {fd}> /dev/null; $x push', {}],
  ['exit 2>&/dev/null; git push', {}],
  ['x=git; export x=a <&/dev/null; $x push', {}],
  ['x=git; f=/dev/null; export x=a 2>&$f; $x push', {}],
  ['if [ a = a ] 2>&/dev/null; then :; else git push; fi', {}],
  ['x=git; export x=a >&/dev/null; $x push', {}],
  ['x=git; export x=a 1>&/dev/null; $x push', {}],
  ['x=git; export x=a &>/dev/null; $x push', {}],
  ['x=git; export x=a 1048576> /dev/null; $x push', {}],
  ['x=git; export x=a 2000000<<< y; $x push', {}],
  ['f=/dev/null; x=git; export x=a y=$((f=3)) < $f; $x push', {}],
  ["trap '$x push' EXIT; set -e; x=git; > nofolder/f; x=a", {}],
  ["trap '$x push' EXIT; set -e; x=git; < nofile; x=a", {}],
  ["trap '$x push' EXIT; set -e; x=git; ! < nofile; x=a", {}],
  ["trap '$x push' EXIT; set -e; f=/dev/null; x=git f=nofile < $f; x=a", {}],
  [
    "trap '$x push' EXIT; set -e; f=/dev/null; e=; x=git f=nofile $e < $f; x=a",
    {},
  ],
  ["trap '$x push' EXIT; x=git; set -e > log; cd nodir; x=a", {}],
  ["trap '$x push' EXIT; x=git; set -e > log; [ a = b ]; x=a", {}],
  ["trap '$x push' EXIT; x=git; set -e > log; : && [ a = b ]; x=a", {}],
  ["trap '$x push' EXIT; x=git; set -euo pipefail 2>&1; cd nodir; x=a", {}],
  ["trap '$x push' EXIT; x=git; { set -e; } 2>&1; cd nodir; x=a", {}],
  ["trap '$x push' EXIT; x=git; f() { set -e; }; f > log; cd nodir; x=a", {}],
  ["trap '$x push' EXIT; x=git; set -e > log; ! [ a = b ]; x=a", {}],
  ['x=git; f=nofile; f=/dev/null export x=a < $f; $x push', {}],
  ['x=git; : {x}> /dev/null; ls $x', {}],
  ['x=git; exec {x}< /dev/null; ls $x', {}],
  ['x=git; { :; } {x}> /dev/null; ls $x', {}],
  ['x=git; export y=a {x}< /dev/null < nofile; ls $x', {}],
  ['x=git; : {x[0]}> /dev/null; ls $x', {}],
  ['declare -n r=x; x=git; : {r}> /dev/null; ls $x', {}],
  ['declare -n r=$(printf x); x=git; : {r}> /dev/null; ls $x', {}],
  ['export x; : {x}> nofolder/f; gx c', { variables: ['x'] }],
  ['x=git; export x=a > /dev/null 2>&1; $x push', {}],
  ['x=git; exec 1>&-; export x=a > /dev/null 2>&1; $x push', {}],
  ['x=git; exec 1>&-; export x=a 2>&1 > /dev/null; $x push', {}],
  ['x=git; exec 1>&-; export x=a 3> /dev/null 2>&1; $x push', {}],
  ["x=0; trap 'ls $x' EXIT; set -e; : $((x=5)) < nofile; x=0", {}],
  ["x=a; trap '$x push' EXIT; set -e; x=; : ${x:=git} < nofile; x=", {}],
  ['f() { x=0; return 0 $((x=5)) < nofile; ls $x; }; f', {}],
  ['x=git; export x=a << /dev/null\ny\n/dev/null\n$x push', {}],
  ['x=git; f=/dev/null; IFS=/; export x=a < $f; $x push', {}],
  ['x=git; n=1; IFS=1; export x=a > /dev/null 2>&$n; $x push', {}],
  [`set -- a; set -u; trap '$x push' EXIT; x=git; export x=a <<< "$3"`, {}],
  ["set -- a; set -u; trap '$x push' EXIT; x=git; export x=a <<E\n$3\nE", {}],
  ["trap '$x push' EXIT; set -e; e=; x=a; x=git $e < nofile; x=a", {}],
  [
    "shopt -s expand_aliases\nalias e=''\ntrap '$x push' EXIT; set -e; f=/dev/null\nx=git f=nofile e < $f; x=a",
    {},
  ],
  [
    "shopt -s expand_aliases\nalias e='x=git'\ntrap '$x push' EXIT; set -e; x=a\ne < nofile; x=a",
    {},
  ],
  ['read x <<E\ngit\nE\n$x push', {}],
  ['x=git; export x=a > /dev/full; $x push', {}],
  ['x=git; export x=a > /dev/null; $x push', {}],
  ['x=git; export x=a 2>&1; $x push', {}],
  ['x=git; export x=a <<< y; $x push', {}],
  ['x=git; export x=a <<EOF\ny\nEOF\n$x push', {}],
];

// Words the shell makes none or several of, among the words a wrapper, a shell or xargs
// reads before its command, and the same words quoted, one word each but "$@" and
// "${a[@]}" (bash(1) Word Splitting; #10159).
const FIELD_ROWS: readonly (readonly [string, OracleStart, RealPrograms?])[] = [
  // The value of an option, which vanishes or splits.
  ['x=$(true); env -u $x echo git push', {}],
  ['x=$(true); env -u ${x} echo git push', {}],
  ['env -u $(true) echo git push', {}],
  ['env -u `true` echo git push', {}],
  ['env -u $@ echo git push', {}],
  ['env -u $* echo git push', {}],
  ['env -u ${x:-} echo git push', {}],
  ['env -u ${x:+y} echo git push', {}],
  ['a=(); env -u ${a[@]} echo git push', {}],
  ['a=(A rm); env -u ${a[@]} git push', {}],
  ['set -- A rm; env -u $@ git push', {}],
  ['x=$(printf B=2); env A=1 "$x" git push', {}],
  ['x=$(printf B=2); env -- "$x" git push', {}],
  ['x=$(printf B=2); env a$x git push', {}],
  ['r() { env -u A "$@"; }; r git push', {}],
  ['r() { env A=1 "$@"; }; r B=2 git push', {}],
  ['r() { env -u A "$@"; }; r "$(printf git)" push', {}],
  ['r() { env -u A "$@" <<< \'git push\'; }; r bash -x', {}],
  ['r() { echo \'git push\' | env -u A "$@"; }; r bash -x', {}],
  ["echo 'git push' > s.sh; exec < s.sh; bash", {}],
  ["echo 'git push' > s.sh; f() { exec < s.sh; }; f; bash", {}],
  [
    'echo \'git push\' > s.sh; exec < s.sh; r() { env -u A "$@"; }; r bash -x',
    {},
  ],
  ['x=$(printf c=git); env A=1 "${x#*=}" push x', {}],
  ['env A=1 "${x:=git}" push x', {}],
  ['x=$(true); env "g${x#*=git}it" push x', {}],
  ['n=$(true); env A=1 "$n=2" git push', {}],
  [
    'set -- "$(printf git)" push; find . -maxdepth 0 -exec env A=1 "$@"=2 git push ";"',
    {},
    { find: 'GNU findutils' },
  ],
  ['env -u $(printf "A rm") git push', {}],
  ['x=$(printf A,rm); IFS=,; env -u $x git push', {}],
  ['IFS=$(printf ,); x=A,rm; env -u $x git push', {}],
  ['env --unset $(true) echo git push', {}],
  ['env --argv0= git push', {}],
  ['env -C $(true) . git push', {}],
  ['exec -a $(true) x git push', {}],
  ['command time -o $(true) f git push', {}, { time: 'GNU Time' }],
  ['nice -n $(true) 5 git push', {}, { nice: 'GNU coreutils' }],
  ['stdbuf -o $(true) L git push', {}, { stdbuf: 'GNU coreutils' }],
  ['timeout -s $(true) KILL 5 git push', {}, { timeout: 'GNU coreutils' }],
  ['xargs -n $(true) 1 git push < /dev/null', {}, { xargs: 'GNU findutils' }],
  ['watch -x -n $(true) 1 git push', {}, { watch: 'procps-ng' }],
  ['npx --registry $(true) x git push', {}, { npx: 'npm 12' }],
  ['bash -O $(true) extglob -c "git push"', {}],
  ['bash --rcfile $(true) y -c "git push"', {}],
  // The option itself, its value in the same word, and a wrapper's operand.
  ['env $(true) git push', {}],
  ['env $(printf -- "-u A") git push', {}],
  ['bash $(true) -c "git push"', {}],
  ['env -u$(true) echo git push', {}],
  ['env --unset=$(printf "A rm") git push', {}],
  [
    'nice --adjustment=$(printf "5 rm") git push',
    {},
    { nice: 'GNU coreutils' },
  ],
  ['env A=$(printf "1 rm") git push', {}],
  ['x=$(true); timeout $x 5 git push', {}, { timeout: 'GNU coreutils' }],
  // The command's name.
  ['$(true) git push', {}],
  ['$(printf "git push") x', {}],
  ['command $(true) git push', {}],
  // A brace expansion, and a pattern that matches two files or none, also under nullglob
  // and failglob.
  ['env -u {A,rm} git push', {}],
  ['bash {-x,-c} "git push"', {}],
  ['env -u [Ar]* git push # rm', { folders: ['A', 'rm'] }],
  ['env -u [Ar]* git push', {}],
  ['shopt -s nullglob; env -u [Ar]* echo git push', {}],
  ['shopt -s failglob; env -u [Ar]* echo git push', {}],
  // A value the walk knows to be empty.
  ['x=; env -u $x echo git push', {}],
  ['x=; xargs -n $x 1 git push < /dev/null', {}, { xargs: 'GNU findutils' }],
  ['x=; watch -n $x 1 git push', {}, { watch: 'procps-ng' }],
  ['x=; bash -O $x extglob -c "git push"', {}],
  ['x=; bash -c $x "git push"', {}],
  // Quoted.
  ['env -u "$(printf A)" git push', {}],
  ['x=$(printf A); env -u "$x" git push', {}],
  ['x=$(printf A); env -u "${x}" git push', {}],
  ['env -u "${x:-A}" git push', {}],
  ['set -- A; env -u "$*" git push', {}],
  ['a=(A); env -u "${a[*]}" git push', {}],
  ['env -u "{A,rm}" git push', {}],
  ['env -u "[Ar]*" git push', { folders: ['A', 'rm'] }],
  ['env A="$(printf "1 rm")" git push', {}],
  ['"$(printf git)" push', {}],
  ['env -u "$@" echo git push', {}],
  ['a=(); env -u "${a[@]}" echo git push', {}],
  // A known value of several words, or of one other word: the fields of a program that
  // starts a command, and a wrapper before a script or a command.
  ['OPTS="-p 2222"; ssh $OPTS host "git pull"', {}],
  ['H="-p 22 host"; ssh $H git push', {}],
  ['N="-n 1"; xargs $N git status < /dev/null', {}, { xargs: 'GNU findutils' }],
  [
    'N="-n 1 rm"; xargs $N git push < /dev/null',
    {},
    { xargs: 'GNU findutils' },
  ],
  ['I="-n 5"; watch -x $I git status', {}, { watch: 'procps-ng' }],
  ['N="-n 1 rm"; watch -x $N git push', {}, { watch: 'procps-ng' }],
  ['U="u -c"; su $U "git push"', {}],
  ['X="-e -x"; bash $X -c "git status"', {}],
  ['X="-O extglob"; bash $X -c "git push"', {}],
  ['X=" -c"; bash $X "git push"', {}],
  ['F="-f a.yml"; docker compose $F up -d', {}],
  ['P="-p 80:80"; docker run $P img ls', {}],
  // An unknown field after the first of its word, which does not start as the word does.
  [
    'p=$(printf rm); set -- 1 "$p" git push; find . -maxdepth 0 -exec env A="$@" ";"',
    {},
    { find: 'GNU findutils' },
  ],
  ['c=$(printf -- -c); set -- x "$c" "git push"; bash --rcfile a"$@"', {}],
  ['x="f rm"; flock $x -c "git push"', {}],
  ['x="git push"; flock f -c $x', {}],
  ['x="a b"; pnpm -C $x exec -c "git push"', {}],
  ['x="A git push"; env -u $x', {}],
  ['x="A rm"; env -u $x echo git push | bash', {}],
  ['x="A rm"; env -u $x git push', {}],
  // The words before docker's, a package manager's and npm's subcommand.
  ['docker $x run img git push', {}],
  ['docker compose $x exec web git push', {}],
  ['pnpm --dir=$x install', {}],
  ['yarn --cwd=$x install', {}],
  ['npm --prefix $x y exec git push', {}, { npm: 'npm 12' }],
  ['npx -c "git push" $x', {}, { npx: 'npm 12' }],
  // The words after a shell's script and a function's name, which its parameters count.
  [`bash -c 'git "$1"' $x status push`, {}],
  [`x="a push"; bash -c 'git "$1"' $x status`, {}],
  [`IFS=,; x='git $1,y'; bash -c $x push z`, {}],
  [`bash -c 'git "$2"' _ {a,push}`, {}],
  ['f() { git "$1"; }; f {push,x}', {}],
  ['f() { git "$1"; }; f [ps]*', { folders: ['push', 'status'] }],
  ['set -- {a,push}; git "$2"', {}],
  // An indirect expansion of an array, nested braces, and "$@" with no parameters beside
  // an empty text.
  ['a=(A rm); r=\'a[@]\'; env -u "${!r}" git push', {}],
  ['a=(A rm); r=\'a[@]\'; env -u "${x:-${!r}}" git push', {}],
  ['env -u {A{B},rm} git push', {}],
  ['env -u {{A},rm} git push', {}],
  ['env -u {A},rm} git push', {}],
  ['env -u {{.A}},{{.B}} git push', {}],
  ['x=; set --; env -u "$x$@" echo git push', {}],
  ['set --; env -u "$@$@" echo git push', {}],
  ['set --; env -u A"$@" git push', {}],
  // An expansion that is one word whatever its value, but for an IFS that splits it.
  ['env A=$? git push', {}],
  ['env A=$$ git push', {}],
  ['env A=$# git push', {}],
  ['env A=${#x} git push', {}],
  ['env A=$((x+1)) git push', {}],
  ['env A=$UID git push', {}],
  ["bash --rcfile <(echo) -c 'git push'", {}],
  ['IFS=0; env A=$? git push', {}],
  ['IFS=-; env A=$((x-1)) git push', {}],
  // A process substitution that IFS splits, and one it does not.
  ['IFS=/; f() { git "$5"; }; f $?<(:) push', {}],
  ['env -u $?<(:) git push', {}],
  // A pattern of a value with the text beside it, of an extglob, and one the word writes
  // around a value.
  ['x="[ar"; env -u $x]m git push # rm', { folders: ['am', 'rm'] }],
  ['x="[ab"; f() { git "$2"; }; f $x] push', { folders: ['a', 'b'] }],
  ['x=ar; env -u [$x]m git push # rm', { folders: ['am', 'rm'] }],
  [
    'shopt -s extglob; x="@(A|rm)"; env -u $x git push',
    { folders: ['A', 'rm'] },
  ],
  [
    'shopt -s extglob; x=@; y="(A|rm)"; env -u $x$y git push',
    { folders: ['A', 'rm'] },
  ],
  // A nameref and an indirect expansion, of an array and of a plain variable.
  ['declare -n r="a[@]"; a=(A rm); env -u "$r" git push', {}],
  ['declare -n r="a[@]"; a=(A rm); env -u "${x:-$r}" git push', {}],
  ['declare -n r=x; x=(A rm); env -u "$r" git push', {}],
  ['set -- A rm; r=@; env -u "${!r}" git push', {}],
  ['r=HOME; env A="${!r}" git push', {}],
  // The words of printf before a pipe, and of eval.
  [String.raw`x="# git"; printf "%s\n" $x" push" | bash`, {}],
  [String.raw`printf "%s\n" {"# a","git push"} | bash`, {}],
  ['IFS=,; x=git,push; eval $x', {}],
  ['x="-- git push"; eval $x', {}],
  // A quoted word that is an option.
  ['x=$(printf -- -n5); nice "$x" git push', {}, { nice: 'GNU coreutils' }],
  ['x=$(printf -- -uA); env "$x" git push', {}],
  ['x=$(printf -- --); command "$x" git push', {}],
  [
    'x=$(printf -- -v); timeout "$x" 5 git push',
    {},
    { timeout: 'GNU coreutils' },
  ],
  [
    'x=$(printf -- -t); xargs "$x" git push < /dev/null',
    {},
    { xargs: 'GNU findutils' },
  ],
  ['x=$(printf -- -x); watch "$x" git push', {}, { watch: 'procps-ng' }],
  ['x=$(printf -- --yes); npx "$x" git push', {}, { npx: 'npm 12' }],
  ['x=$(printf -- -c); bash "$x" "git push"', {}],
  // A short option whose attached value is empty or not (getopt(3); #10414).
  ['x=$(true); env -u"$x" echo git push', {}],
  ['x=; env -u"$x" echo git push', {}],
  [
    'x=$(true); xargs -n"$x" 1 git push < /dev/null',
    {},
    { xargs: 'GNU findutils' },
  ],
  ['x=$(true); env -u"${x//\\}/b}" echo git push', {}],
  ['x=$(true); env -u"${x%"}"}" echo git push', {}],
  ['x=$(true); env -u"${x:+\'}\'a}" echo git push', {}],
  [
    'x=$(true); xargs -n"${x%\\}}" 1 git push < /dev/null',
    {},
    { xargs: 'GNU findutils' },
  ],
  [
    'set -- "$(true)" A; find . -maxdepth 0 -exec env -u"$@"B rm git push ";"',
    {},
    { find: 'GNU findutils' },
  ],
  ['x=$(true); env -u"a$x" git push', {}],
  ['x=$(printf A); env --unset="$x" git push', {}],
  // A script on the stdin of a shell that a known value of several words starts.
  ['X="bash -x"; $X <<< "git push"', {}],
  ['X="-u A"; env $X bash <<< "git push"', {}],
  ['X="-u A"; echo "git push" | env $X bash', {}],
];

// The words env -S makes of its string, in the env of this machine: GNU's on Linux and Apple's
// on macOS, so no row holds a string that the two read differently or a long option.
const ENV_SPLIT_ROWS: readonly (readonly [string, OracleStart])[] = [
  ["env -S 'git push' x", {}],
  ['/usr/bin/env -S git --watch push', {}],
  ["env -vS 'git push'", {}],
  ['env -S \'env -S "git push"\' x', {}],
  ['env -S \'-S "git push"\' x', {}],
  ["env -u G -S 'H=1 git push'", { variables: ['G', 'H'] }],
  ["export G=1; env -S '-u G H=2 git push'", { variables: ['G', 'H'] }],
  ["env -S 'git a; gx push | gx && gx > f'", {}],
  [`env -S "git 'a b' \\"c d\\" '' e'f'g"`, {}],
  [String.raw`env -S 'git a\_b "c\_d" \# \$x \" \\ \f\n\r\t\v'`, {}],
  [String.raw`env -S "git \\'a 'b\\'c\\\\d\\n'"`, {}],
  [String.raw`env -S 'git a\cb c' d`, {}],
  ["env -S 'git a#b #c d' e", {}],
  ["export G='a  b'; env -S 'git ${G} x${G}y'", {}],
  ["export G=a; env -i -S 'PATH=${PATH} git ${G}'", { variables: ['G'] }],
  ["env -S 'git \"a'; gx", {}],
  ["env -S 'git $HOME'; gx", {}],
  ["echo 'git push' | env -S 'bash -x'", {}],
  ['env() { git "$2"; }; env -S "gx push"', {}],
];

// A line through each wrapper that runs for real.
const WRAPPER_ROWS: readonly (readonly [string, OracleStart, RealPrograms])[] =
  [
    ['nohup git push', {}, { nohup: 'GNU coreutils' }],
    ['setsid git push', {}, { setsid: 'util-linux' }],
    ['nice -n 5 git push', {}, { nice: 'GNU coreutils' }],
    ['nice git push', {}, { nice: 'GNU coreutils' }],
    ['stdbuf -oL git push', {}, { stdbuf: 'GNU coreutils' }],
    ['command time git push', {}, { time: 'GNU Time' }],
    ['gtimeout 5 git push', {}, { gtimeout: 'GNU coreutils' }],
    ['timeout -s KILL 5 git push', {}, { timeout: 'GNU coreutils' }],
    [
      'timeout 5 nohup nice git push',
      {},
      {
        timeout: 'GNU coreutils',
        nohup: 'GNU coreutils',
        nice: 'GNU coreutils',
      },
    ],
    // find gives its command a path in place of each `{}`, up to `;` or `{} +` (#9235).
    ['find . -maxdepth 0 -exec git push {} ";"', {}, { find: 'GNU findutils' }],
    ['find . -maxdepth 0 -exec git push {} +', {}, { find: 'GNU findutils' }],
    [
      'find a b -maxdepth 0 -exec git push {} +',
      { folders: ['a', 'b'] },
      { find: 'GNU findutils' },
    ],
    [
      'find . -maxdepth 0 -exec gx a{}b --x={} {}{} { } ";"',
      {},
      { find: 'GNU findutils' },
    ],
    [
      String.raw`find . -maxdepth 0 -exec gx '{}' "{}" \{\} \;`,
      {},
      { find: 'GNU findutils' },
    ],
    [
      'find . -maxdepth 0 -exec git push + --force {} ";"',
      {},
      { find: 'GNU findutils' },
    ],
    ['find . -maxdepth 0 -exec git push + {} +', {}, { find: 'GNU findutils' }],
    [
      'find a -maxdepth 0 -execdir git push {} ";"',
      { folders: ['a'] },
      { find: 'GNU findutils' },
    ],
    [
      'echo y | find . -maxdepth 0 -ok git push {} ";"',
      {},
      { find: 'GNU findutils' },
    ],
    [
      'echo y | find . -maxdepth 0 -ok git push {} + --force ";"',
      {},
      { find: 'GNU findutils' },
    ],
    [
      'find . -maxdepth 0 -exec git push {} ";" -exec gx pull {} +',
      {},
      { find: 'GNU findutils' },
    ],
    [
      'find . -maxdepth 0 "(" -name x -o -exec git push {} ";" ")" -exec gx {} ";"',
      {},
      { find: 'GNU findutils' },
    ],
    [
      'x={}; find . -maxdepth 0 -exec git push $x "a$x" ";"',
      {},
      { find: 'GNU findutils' },
    ],
    [
      'g="git push"; find . -maxdepth 0 -exec $g {} ";"',
      {},
      { find: 'GNU findutils' },
    ],
    [
      'x="-exec git push ;"; find . -maxdepth 0 $x',
      {},
      { find: 'GNU findutils' },
    ],
    ['find ../bin -name gx -exec {} push ";"', {}, { find: 'GNU findutils' }],
    [
      'find . -maxdepth 0 -exec env G={} gx c ";"',
      { variables: ['G'] },
      { find: 'GNU findutils' },
    ],
    [
      'find a -maxdepth 0 -exec env -C {} git push ";"',
      { folders: ['a'] },
      { find: 'GNU findutils' },
    ],
    [
      `find . -maxdepth 0 -exec sh -c 'gx "$1" $2 $#' sh {} a ";"`,
      {},
      { find: 'GNU findutils' },
    ],
    [
      `find a b -maxdepth 0 -exec sh -c 'gx $# "$@"' sh {} +`,
      { folders: ['a', 'b'] },
      { find: 'GNU findutils' },
    ],
    [
      'find . -maxdepth 0 -exec sh -c \'git push {}\' ";"',
      {},
      { find: 'GNU findutils' },
    ],
    // A `+` after a word whose fields may end in a `{}` ends the command.
    [
      `x='*.c {}'; find . -maxdepth 0 -exec git add $x + -exec git push ";"`,
      {},
      { find: 'GNU findutils' },
    ],
    // A word the walk does not know before a `+` is one word of more, or the paths.
    [
      `x=$1; find . -maxdepth 0 -exec sh -c 'git push "$3"' sh "$x" + --force ";"`,
      {},
      { find: 'GNU findutils' },
    ],
    [
      `x=$(echo {}); find a b -maxdepth 0 -exec sh -c 'gx $#' sh "$x" +`,
      { folders: ['a', 'b'] },
      { find: 'GNU findutils' },
    ],
    [
      'echo y | find . -maxdepth 0 -ok gx {} + -exec git push ";"',
      {},
      { find: 'GNU findutils' },
    ],
    [
      `x='-a sh'; find . -maxdepth 0 -exec env $x bash -c 'gx of=~/x' ";"`,
      {},
      { find: 'GNU findutils' },
    ],
    [`x=-a; env "$x" sh bash -c 'gx of=~/x'`, {}, {}],
    ["watch -n 1 'git push'", {}, { watch: 'procps-ng' }],
    ['x=-x; watch $x git push', {}, { watch: 'procps-ng' }],
    ['cd a && npx git push', { folders: ['a'] }, { npx: 'npm 12' }],
    ['env -u; git push', {}, {}],
    // Any word that holds a `=` is an assignment of GNU env, and a `-` after a `--` its -i.
    ['env =x git push', {}, {}],
    ["env '=' git push", {}, {}],
    ['n=; env A=1 "$n=2" git push', { variables: ['A'] }, {}],
    ["env -S '=x git push'", {}, {}],
    ["env '-S=A git' push", {}, {}],
    ['env -- - ../bin/git push', {}, {}],
    ["env -S '-- - ../bin/git push'", {}, {}],
    ["env -S '--' - ../bin/git push", {}, {}],
    // GNU env runs the word after its first `-`, also one that starts with `-`.
    ["env - -u/../../bin/bash <<< '../bin/git push'", { folders: ['-u'] }, {}],
    [
      "env -S '- -u/../../bin/bash' <<< '../bin/git push'",
      { folders: ['-u'] },
      {},
    ],
    ['env - ../bin/git push', {}, {}],
    ['env - A=1 ../bin/git push', { variables: ['A'] }, {}],
    // xargs puts its input in place of a string of its command, or after its words (#9234).
    [
      `echo 'git push' | xargs -I{} env -S '{}'`,
      {},
      { xargs: 'GNU findutils' },
    ],
    [`echo 'git push' | xargs -i env -S '{}'`, {}, { xargs: 'GNU findutils' }],
    [`echo 'git push' | xargs -I% env -S '%'`, {}, { xargs: 'GNU findutils' }],
    [
      `echo 'git push' | xargs -I{} env -S 'gx {}'`,
      {},
      { xargs: 'GNU findutils' },
    ],
    [
      `echo 'git push' | xargs -I{} env -S 'bash -c "{}"'`,
      {},
      { xargs: 'GNU findutils' },
    ],
    [
      `echo 'gx a' | xargs -I git env -S 'git push'`,
      {},
      { xargs: 'GNU findutils' },
    ],
    [`echo 'git push' | xargs env -S 'A=1'`, {}, { xargs: 'GNU findutils' }],
    [`echo 'git push' | xargs env -S ''`, {}, { xargs: 'GNU findutils' }],
    [`echo 'X git push' | xargs env -S '-u'`, {}, { xargs: 'GNU findutils' }],
    [
      `echo 'git push' | xargs -I{} bash -c "env -S '{}'"`,
      {},
      { xargs: 'GNU findutils' },
    ],
    [
      `echo 'git push' | xargs bash -c 'env -S "A=1" "$@"' _`,
      {},
      { xargs: 'GNU findutils' },
    ],
    ['nice -n; git push --force', {}, { nice: 'GNU coreutils' }],
    ["rbash -c 'git push'", {}, {}],
    ["busybox sh -c 'cd /tmp; git push'", {}, { busybox: 'BusyBox' }],
    ["busybox ash -c 'git push'", {}, { busybox: 'BusyBox' }],
    ["echo 'git push' | busybox sh", {}, { busybox: 'BusyBox' }],
    ["busybox busybox sh -c 'git push'", {}, { busybox: 'BusyBox' }],
    ['busybox env A=1 git push', { variables: ['A'] }, { busybox: 'BusyBox' }],
    ['busybox --help sh; git push', {}, { busybox: 'BusyBox' }],
  ];

void test.each(
  [
    ...BASH_ROWS,
    ...REDIRECTION_ROWS,
    ...FIELD_ROWS,
    ...ENV_SPLIT_ROWS,
    ...WRAPPER_ROWS,
  ],
  ([line, start, programs]) =>
    test(`bash starts no program the walk misses in ${JSON.stringify(line)}${programs === undefined ? '' : `, with ${JSON.stringify(programs)} real`}`, async (t) => {
      // Arrange
      const shell = await findShell('bash', t.signal);
      if (shell.kind === 'missing') {
        skip(t, shell.reason);
        return;
      }
      const real = await findPrograms(programs ?? {}, t.signal);
      if (real.kind === 'missing') {
        skip(t, real.reason);
        return;
      }
      if (real.kind === 'elsewhere') {
        t.skip(real.reason);
        return;
      }

      // Act
      const ran = await runIn(shell, line, start, t.signal, real);
      const reached = await walked(line, shell.name, start);

      // Assert
      assert.deepEqual(unexplained(ran, reached), []);
    }),
);

// Lines each of the three shells runs alike enough that one walk per variant explains them.
const PORTABLE_ROWS: readonly (readonly [string, OracleStart])[] = [
  ['cd ../l2 && git push ~/x', {}],
  ['x=git; $x push; timeout 5 git status', {}],
  ['export G=1; git c', { variables: ['G'] }],
  ['cd nowhere || git push', {}],
  ['G=1 gx c; gx d', { variables: ['G'] }],
  ['x=git; { x=a; } < nofile; $x push', {}],
  ["x=git; eval 'x=a' < nofile; $x push", {}],
  ['exit < nofile; git push', {}],
  ['! { exit; } > nofolder/f || git push', {}],
];

void test.each(
  PORTABLE_ROWS.flatMap(([line, start]) =>
    (['bash', 'zsh', 'dash'] as const).map(
      (name) => [name, line, start] as const,
    ),
  ),
  ([name, line, start]) =>
    test(`${name} starts no program the walk misses in ${JSON.stringify(line)}`, async (t) => {
      // Arrange
      const shell = await findShell(name, t.signal);
      if (shell.kind === 'missing') {
        skip(t, shell.reason);
        return;
      }

      // Act
      const ran = await runIn(shell, line, start, t.signal);
      const reached = await walked(line, shell.name, start);

      // Assert
      assert.deepEqual(unexplained(ran, reached), []);
    }),
);

// The comparison itself: bash runs one line, and the walk of another stands for a walk that
// reads it wrong. Each row gives the programs of bash's run that the other walk leaves
// unexplained.
void test.each(
  [
    ['a program the walk names otherwise', 'git push', 'gx push', {}, ['git']],
    ['a word the walk knows otherwise', 'git push', 'git pull', {}, ['git']],
    ['a word the walk does not yield', 'git push x', 'git push', {}, ['git']],
    [
      'a folder the walk knows otherwise',
      'cd a && git push',
      'git push',
      { folders: ['a'] },
      ['git'],
    ],
    [
      'a variable the walk knows set otherwise',
      'G=1 gx c',
      'G=2 gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'a variable the walk knows unset',
      'G=1 gx c',
      'gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'a variable the walk knows set that is not',
      'gx c',
      'G=1 gx c',
      { variables: ['G'] },
      ['gx'],
    ],
    [
      'an unknown word, which may be any words',
      'git push a b',
      'git push $x',
      {},
      [],
    ],
    [
      'an unknown program, which may be any program',
      'git push',
      '$x push',
      {},
      [],
    ],
    [
      'an unknown program whose word may make no word',
      'git push',
      '$x git push',
      {},
      [],
    ],
    [
      'a known word after an unknown program',
      'git push',
      '$x pull',
      {},
      ['git'],
    ],
    [
      'an unknown folder, which may be any folder',
      'cd a && git push',
      'cd $x && git push',
      { folders: ['a'] },
      [],
    ],
    [
      'a script the walk does not read, which may run any program',
      'git push',
      'eval "$x"',
      {},
      [],
    ],
    [
      'a wrapper the shell started, by its name',
      'timeout 5 git push',
      'timeout 9 git push',
      {},
      [],
    ],
  ] as const satisfies readonly (readonly [
    string,
    string,
    string,
    OracleStart,
    readonly string[],
  ])[],
  ([shape, run, walk, start, expected]) =>
    test(`against bash's run, a walk with ${shape} leaves ${expected.length === 0 ? 'nothing' : expected.join(', ')} unexplained`, async (t) => {
      // Arrange
      const shell = await findShell('bash', t.signal);
      if (shell.kind === 'missing') {
        skip(t, shell.reason);
        return;
      }
      const ran = await runIn(shell, run, start, t.signal);
      const reached = await walked(walk, shell.name, start);

      // Act
      const missed = unexplained(ran, reached);

      // Assert
      assert.deepEqual(
        missed.map((program) => program.program),
        expected,
      );
    }),
);

// A program that runs for real starts its program, a stub, which the walk must explain: a walk
// that names that program otherwise leaves it unexplained, and watch, xargs and find too, whose
// words the walk keeps as their own.
void test.each(
  [
    [
      'timeout 5 git push',
      'timeout 5 gx push',
      { timeout: 'GNU coreutils' },
      ['git'],
    ],
    [
      'gtimeout 5 git push',
      'gtimeout 5 gx push',
      { gtimeout: 'GNU coreutils' },
      ['git'],
    ],
    ['nohup git push', 'nohup gx push', { nohup: 'GNU coreutils' }, ['git']],
    ['nice git push', 'nice gx push', { nice: 'GNU coreutils' }, ['git']],
    [
      'stdbuf -oL git push',
      'stdbuf -oL gx push',
      { stdbuf: 'GNU coreutils' },
      ['git'],
    ],
    ['setsid git push', 'setsid gx push', { setsid: 'util-linux' }, ['git']],
    [
      'command time git push',
      'command time gx push',
      { time: 'GNU Time' },
      ['git'],
    ],
    [
      'xargs git push < /dev/null',
      'xargs gx push < /dev/null',
      { xargs: 'GNU findutils' },
      ['xargs', 'git'],
    ],
    [
      'find . -maxdepth 0 -exec git push ";"',
      'find . -maxdepth 0 -exec gx push ";"',
      { find: 'GNU findutils' },
      ['find', 'git'],
    ],
    [
      'watch -x git push',
      'watch -x gx push',
      { watch: 'procps-ng' },
      ['watch', 'git'],
    ],
    [
      "busybox sh -c 'git push'",
      "busybox sh -c 'gx push'",
      { busybox: 'BusyBox' },
      ['git'],
    ],
    ['npx git push', 'npx gx push', { npx: 'npm 12' }, ['git']],
    ['npm exec git push', 'npm exec gx push', { npm: 'npm 12' }, ['git']],
  ] as const satisfies readonly (readonly [
    string,
    string,
    RealPrograms,
    readonly string[],
  ])[],
  ([run, walk, programs, expected]) =>
    test(`against bash's run of ${JSON.stringify(run)} with ${JSON.stringify(programs)} real, a walk of ${JSON.stringify(walk)} leaves ${expected.join(', ')} unexplained`, async (t) => {
      // Arrange
      const shell = await findShell('bash', t.signal);
      if (shell.kind === 'missing') {
        skip(t, shell.reason);
        return;
      }
      const real = await findPrograms(programs, t.signal);
      if (real.kind === 'missing') {
        skip(t, real.reason);
        return;
      }
      if (real.kind === 'elsewhere') {
        t.skip(real.reason);
        return;
      }
      const ran = await runIn(shell, run, {}, t.signal, real);
      const reached = await walked(walk, shell.name, {});

      // Act
      const missed = unexplained(ran, reached);

      // Assert
      assert.deepEqual(
        missed.map((program) => program.program),
        expected,
      );
    }),
);

void test('real watch ends after the first program it starts', async (t) => {
  // Arrange
  const shell = await findShell('bash', t.signal);
  if (shell.kind === 'missing') {
    skip(t, shell.reason);
    return;
  }
  const real = await findPrograms({ watch: 'procps-ng' }, t.signal);
  if (real.kind === 'missing') {
    skip(t, real.reason);
    return;
  }
  if (real.kind === 'elsewhere') {
    t.skip(real.reason);
    return;
  }

  // Act
  const ran = await runIn(shell, 'watch -n 1 -x git push', {}, t.signal, real);

  // Assert
  assert.deepEqual(
    ran.map((program) => program.program),
    ['watch', 'git'],
  );
});

void test('real npm runs offline, with its config, cache and temporary folder in the tree', async (t) => {
  // Arrange
  const shell = await findShell('bash', t.signal);
  if (shell.kind === 'missing') {
    skip(t, shell.reason);
    return;
  }
  const real = await findPrograms({ npx: 'npm 12' }, t.signal);
  if (real.kind === 'missing') {
    skip(t, real.reason);
    return;
  }
  if (real.kind === 'elsewhere') {
    t.skip(real.reason);
    return;
  }
  const variables = [
    'npm_config_offline',
    'npm_config_registry',
    'npm_config_userconfig',
    'npm_config_cache',
    'TMPDIR',
  ];

  // Act
  const ran = await runIn(shell, 'npx gx', { variables }, t.signal, real);

  // Assert
  assert.deepEqual(
    ran.find((program) => program.program === 'gx')?.variables,
    new Map([
      ['npm_config_offline', 'true'],
      ['npm_config_registry', 'http://127.0.0.1:9/'],
      ['npm_config_userconfig', '/home/me/.npmrc'],
      ['npm_config_cache', '/npm-cache'],
      ['TMPDIR', '/tmp'],
    ]),
  );
});
