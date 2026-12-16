# @zukhruf/shell

> **Accepted.** Ezz accepted this API on 2026-12-16 ("Approve, build it"), with the rulings in [Decisions](#decisions). The paper was written on 2026-12-16 from the cross-repo package survey of 2026-12-16.

Read a shell command line the way bash runs it, before it runs. The package parses the line with mvdan/sh (through npm `sh-syntax`, #7492) and walks the tree into its **simple commands**, in the order the shell runs them. For each simple command it gives the **program word** behind the **wrappers** (`env`, `timeout`, `sudo`, `nice`, `nohup`, `time`, `exec`, `command`…), the folder the command runs in after each `cd`, the environment it starts with, and its redirections. It reads the scripts that a command runs in turn: a `bash -c` string, a heredoc fed to a shell, `eval`, an alias, `env -S`, the command of `find -exec` and `xargs`, the remote script of `ssh` and `docker exec`.

The package says what a line runs. It never says whether a command is allowed: that verdict stays in each host (see [Owner table](#owner-table)).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/shell
```

```ts
import { ShellParser } from '@zukhruf/shell';

// Once per process: compile the installed sh-syntax main.wasm and keep the parser.
const shell = await ShellParser.load();

const line = shell.parse(
  `env FOO=1 timeout 5 git -C x commit -m "a b" && bash -c 'rm -rf y' | tee z; eval "git push"`,
  'bash',
);
for (const reached of line.walk({
  cwd: '/work',
  home: '/home/me',
  environment: { variables: new Map(), rest: 'unset' },
}))
  if (reached.kind === 'program')
    console.log(
      reached.depth,
      reached.name,
      reached.args.map((w) => w.text),
    );
```

Output:

```
0 git [ '-C', 'x', 'commit', '-m', 'a b' ]
0 bash [ '-c', 'rm -rf y' ]
1 rm [ '-rf', 'y' ]
0 tee [ 'z' ]
0 eval [ 'git push' ]
0 git [ 'push' ]
```

sh-syntax alone gives 4 `CallExpr` nodes whose first words are `env`, `bash`, `tee` and `eval`. It does not see `git` behind `env FOO=1 timeout 5`, `rm` inside the `-c` string, or `git push` inside `eval` (probed 2026-12-16). That gap is this package.

## Parse a line

`new ShellParser(module)` starts mvdan/sh's parser from `module`: sh-syntax's `main.wasm`, compiled by the host with `WebAssembly.compile` ([ADR 0007](./docs/adr/0007-the-host-supplies-the-parsers-wasm-and-a-broken-runtime-restarts-from-it.md)). A module that is not that program throws here. Make one parser and keep it.

`await ShellParser.load()` makes one from the `main.wasm` of the sh-syntax installed beside the package: it resolves `sh-syntax/main.wasm` with `import.meta.resolve` from the package's own module, reads it and compiles it, as esbuild-wasm's `initialize()` and web-tree-sitter's `Parser.init()` find their wasm when given no path. Use it in a host that runs from `node_modules`. A host whose bundle ships no `node_modules/sh-syntax` cannot use it: nothing resolves the package there, so it passes its own module ([Bundle the package](#bundle-the-package)).

`shell.parse(text, variant)` parses `text` in one **shell variant**: `'bash'`, `'posix'`, `'mksh'` or `'zsh'`, the four languages of mvdan/sh (`syntax.LangBash`, `LangPOSIX`, `LangMirBSDKorn`, `LangZsh`). A text that is not in the language throws `ShellSyntaxError`. mvdan/sh parses all or nothing, so no partial tree exists. The parse is synchronous, so the walk can parse each nested script as it meets it, with the same parser.

## Bundle the package

A host that ships a bundle with no node_modules ships sh-syntax's `main.wasm` beside it, and gives the parser that module, compiled from there. `ShellParser.load()` would look for the package `sh-syntax`, which the bundle does not ship.

```ts
import { readFileSync } from 'node:fs';

import { ShellParser } from '@zukhruf/shell';

const shell = new ShellParser(
  await WebAssembly.compile(
    readFileSync(new URL('./main.wasm', import.meta.url)),
  ),
);
```

The bundle holds the package's dependencies `nopt` and `@npmcli/config`, npm's parser of its options. They are CommonJS modules that `require` Node's builtins, so an ES module bundle defines `require` at its top, as esbuild's `banner` does:

```ts
import { build } from 'esbuild';

await build({
  entryPoints: ['host.ts'],
  outfile: 'bundle/host.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});
```

After a failure that breaks the Go runtime, the parser starts a new one from this module, so it never looks for the package `sh-syntax`. One read is left that the package cannot move: sh-syntax's `sync` entry reads `../../main.wasm` beside its own module when it is imported (sh-syntax 0.8.7 `lib/sync/index.js`). In a bundle that path is beside the bundle's folder, so the build has to point it at the bundle's `main.wasm`, as shell-guard's esbuild plugin does by swapping `sh-syntax/sync` (agent-plugin `apps/coding/hooks/shell-guard/build.ts`).

## Walk the simple commands of a line

`line.walk(start)` returns an iterator. It yields four kinds of item, in the order the shell meets them:

| `kind`              | What it is                                                                                                                                         | When                                                                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'script'`          | A `Script`: the line itself, or a script that a command runs (`-c` string, heredoc to a shell, eval text…)                                         | Before the commands of that script, also for a script with no command                                                                                   |
| `'program'`         | A `ProgramCommand`: a simple command whose program word is known                                                                                   | Each simple command on a path the walk reads; the commands of a function that is never called yield nothing                                             |
| `'unknown-program'` | An `UnknownProgramCommand`: a simple command whose program word holds an expansion the walk cannot resolve (`$TOOL push`, `"$(which git)" status`) | Each such command                                                                                                                                       |
| `'unwalked'`        | An `UnwalkedScript`: a script or command that a command runs, which the walk does not read                                                         | `eval "$x"`, `bash -c "git $x"`, `curl x \| bash` (text not known), `nice --bogus git` (an option not in the synopsis), a nesting deeper than the limit |

Stop the walk with `break`. The iterator stops at once, and parses no more nested scripts. Each call of `walk` starts a new walk of the same tree.

An `UnwalkedScript` names the command that would run the script (`by`) and why the walk did not read it. The walk never passes over a command it cannot read in silence (D5): where it cannot know what runs, it yields an `UnwalkedScript` or an `UnknownProgramCommand`, never a wrong `ProgramCommand` and never nothing.

- `unknown-text`: the text holds an expansion the walk cannot resolve, or comes from where the line does not say. That is `eval`, `trap`'s action, `env -S`, a runner's `-c` or shell mode, `su -c`, a shell's `-c` word, ssh's and watch's command and an unquoted heredoc or here-string fed to a shell, each with a value the walk does not know (`bash -c "git $x"`); the body of a function the walk cannot read, called by name (one a shell exported to this one with `export -f`, through `BASH_FUNC_NAME%%`, or one that two paths declared with two bodies); a file or a program's output fed to a shell or to ssh as its script (`curl x | bash`, `cat s.sh | sh -s`, `ssh host < s.sh`), except `/dev/null`, which feeds an empty script (`bash < /dev/null` runs nothing); an `ssh -o` whose value the walk does not know, which can name a `ProxyCommand`, and `ssh -F FILE`, whose config file can name one; a call of a name where the environment may have given a function of any name (bash and sh, from a start or a nested shell whose environment's rest is unknown: they declare each `BASH_FUNC_NAME%%`); and the file a nested bash runs first where its environment's `BASH_ENV` may be set to a text that is not empty (sh and zsh read none), after which its script starts from what the walk does not know. This shell fills in a double-quoted or unquoted expansion before the other shell reads the text, so `x='push; rm -rf /'; bash -c "git $x"` runs `rm`; a single-quoted text stays as written.
- `unknown-option`: a wrapper, `xargs`, `ssh`, `watch`, `su` or `docker` has an option that its grammar does not have (`nice --bogus git push`), an abbreviated long option, an option classified as refused (`xargs --process-slot-var`), or an option-like word after `su`'s or `script`'s first operand, where their owners differ on whether getopt permutes (`su root x -c 'git push'`), so the walk cannot tell an option's value from the command. The wrapper is yielded as the program, then this item. `npx` and `npm exec` are read by npm's own parser instead. An option npm 12 refuses and npm 11 runs past (`npm exec nx run a --skip`), a word of unknown value that npm reads before its options end (`npm $sub git push`) and `--script-shell` give this item; for what npm 11 and 12 both refuse (`--version`, `--call` with a command, another subcommand), npm is the program, with no item after it. npm runs its command in a folder the walk does not know (the workspace that holds its folder, or one a config names), so the command's folder is null.
- `depth`: a shell nested deeper than 4 (`bash -c` in `bash -c`…), the fifth `eval`, `trap`, alias or `env -S` text read one in another, and the ninth function call one in another (a function that calls itself).

A nested script that is not in its language throws `ShellSyntaxError` from the iterator, at the item where the walk meets it. The error names the nested text and its variant.

## Find the program behind wrappers

`command.name` is the base name of the program (`/usr/bin/git` → `git`); `command.program` is its word. `command.wrappers` lists each wrapper that the walk took off, in order, with its own words: for `sudo -u root timeout -s KILL 5 nx test`, the wrappers are `{ name: 'sudo', words: [-u, root] }` and `{ name: 'timeout', words: [-s, KILL, 5] }`, and the program is `nx`. A wrapper's `words` are its options and operands, without its own name. The `time` keyword is a wrapper named `time`, with the options mvdan/sh leaves in the command's words. A wrapper with no command after it (`sudo -u root`, `env A=1`, `npx`) is the program itself. A wrapper's options are read as its getopt_long reads them, from the optstring and the `struct option` array of its owner's source (GNU coreutils, util-linux, sudo, findutils, procps-ng, OpenSSH, GNU time, OpenBSD and Apple's shell_cmds, the union of the GNU and the BSD program where both exist), each pinned by version, URL and sha256 in `scripts/grammars.ts`, which writes `src/grammars.generated.ts` (ADR 0006, fifth amendment). So `sudo -u root sed -i` gives `sed`, not `root`, `timeout -q 5 git push` gives `git`, and `nice --help git push`, `setsid --help` or `sudo -h git push` print and run nothing: the wrapper is the program. A long option is read by its full name only; getopt_long's abbreviations are `unknown-option`. Every option of a wrapper's grammar has a meaning the walk applies or is classified as one that changes nothing it yields; where the GNU and BSD owners disagree on reading options after an operand (`su root x -c 'git push'`), the line is `unknown-option`. sudo and doas give the command an environment their policy decides, sudo `-i` and `-R`, su `-l` and `pnpm -r` a folder the walk does not know, and `chroot --skip-chdir` keeps the folder (ADR 0006). The package runners `npx`, `npm exec`, `npm x`, `pnpx`, `pnpm exec`, `pnpm dlx` and `bunx` are wrappers too, each with the options of its own docs (D6): `npx agent-backlog list` gives the program `agent-backlog`, and `pnpm exec tsc` gives `tsc` behind the wrapper `{ name: 'pnpm', words: [exec] }`. `npx` and `npm exec` read their words with npm's own parser, nopt over `@npmcli/config`'s definitions, after npx's own pass (ADR 0006): the command gets the words npm passes it, so `npm exec nx run a -- --flag` runs `nx run a --flag` and `npm exec tsc --json x` runs `tsc x`, and `npm` takes the rest as its words. npm runs no command for an option it does not know, an abbreviated option, `--help`, `--version` or `-c` with a command (`npm exec tsc -c 'git push'` is a usage error), and `--workspace` runs the command in a folder the walk does not know. A runner that runs a script instead (`npx -c '<cmd>'`, `npm exec -c`, `npm x -c`, `pnpm exec -c`, `pnpm dlx -c`, `pnpx -c`) is the program, and its script is walked as POSIX sh, one shell deeper.

The table also holds the other programs whose synopsis runs a command after their options (ADR 0006): `setsid`, `stdbuf`, `flock` (after its file; `flock FILE -c '<cmd>'` runs a script in sh), `ionice`, `chroot` (after the new root, where the command starts), `doas` and `script` (BSD `script FILE <cmd>`; `script -c '<cmd>'` runs a script in sh). `su USER -c '<cmd>'` is the program, and its script is walked as POSIX sh, one shell deeper. An option that says no command follows makes the wrapper the program: `sudo -e`, `sudo -l`, `command -v`, `ionice -p`, `doas -s`.

The program word is read as bash builds it. A known unquoted value is split into fields (`x="rm -rf"; $x /` runs `rm` with `-rf /`), and a value that makes no field leaves the next word as the program. An `IFS` the line sets to a known value splits by bash's rules (`IFS=,; x=git,push; $x` runs `git push`). A brace expansion (`{rm,-rf,/x}`), a pattern (`/usr/bin/gi?`), a split under an `IFS` whose value the walk does not know, or any `IFS` the line sets in zsh, makes words that only the shell or the machine's files decide, so the command is an `UnknownProgramCommand`.

An alias counts where bash expands it (bash(1) ALIASES). bash reads a line, or a compound command, in full before it runs any of it, so an alias defined on a line counts from the next line on, and in a text read after it (an `eval`). So `alias git=true; git push` runs `git`, and the walk yields only `git push`. Where an alias counts, the walk yields the call both as written and with the alias in its place: after `alias g="git push"` on the line before, `g` yields `g` and then `git push`. A shell that is not interactive expands aliases in POSIX sh and mksh, and in bash only after `shopt -s expand_aliases` or `set -o posix`, which a sourced shell snapshot can run where the line does not show it, so the walk does not decide between the two. bash does not expand an alias again inside its own text (`alias ls="ls -a"` then `ls` yields `ls` and `ls -a`). An alias whose value ends in a blank makes bash expand the next word as an alias too: after `alias sudo='sudo '` and `alias g=git`, `sudo g push` yields `g push` and `git push`. Each reading starts from the scope before the call, and a folder, variable or array the two leave apart is unknown after it (ADR 0003). An alias that a function's body defines counts once the function is called. An interactive shell's aliases come from rc files the line does not show.

## Read the folder, the environment and the redirections

- `command.place` is a `LocalPlace` (`cwd`, `environment`, `variables`) or a `RemotePlace` (`via: 'ssh' | 'docker'`). A remote command has no folder or environment that this machine knows, so the type has none.
- `cwd` is the folder after each `cd`, `env -C` and `sudo -D` before the command, or `null` once a `cd` goes where the text does not say, where paths in two folders meet, after a text the walk does not read (`eval "$x"`, `x=$(a); $x`), after a call of a function it cannot read, past the limits of 16 loop passes and 8 calls one in another, for `sudo -i` and `-R`, `su -l`, and `pnpm -r`, `-w` and `--filter`, which run it in a folder the walk does not know, and for every command that `npx` or `npm exec` runs: npm runs it in the workspace that holds its folder, or in one that an option, the environment or an `.npmrc` names.
- `environment` is the environment the program starts with: the start environment, each `export` before it, its own `NAME=value` prefix, each `env` wrapper (`-i`, `-u NAME`, `NAME=value`, and `--env0-from`, which makes every variable unknown), `sudo` and `doas` (their policy decides it: every variable unknown), `stdbuf` (`_STDBUF_I`, `_STDBUF_O`, `_STDBUF_E` and the preload variables), and each exported function as `BASH_FUNC_NAME%%`. It is an `Environment` ([ADR 0010](./docs/adr/0010-the-environment-gives-each-variable-as-set-unknown-or-maybe-unset.md)): `variables` holds each variable the walk knows, and `rest` says what every other name is. Each variable is an `EnvironmentValue`: `{ kind: 'set', value }` when every path into the command sets it to that value; `{ kind: 'unknown' }` when every path sets it, to a value the walk does not know (two paths gave two values, or the text holds an expansion it cannot resolve, or it is a function's text); `{ kind: 'maybe-unset' }` when some paths set it and others do not: `if a; then export A=1; fi`, an `unset` in a branch, `set -a` on one path, a write to a name the walk does not know (`read "$n"`) after `export G`, `unset "$n"`, or a script it does not read (`eval "$x"`), which may unset any variable. `rest` is `'unset'` while every other name is unset on every path, and `'unknown'` once a name the walk does not know may be exported: `export "$n"`, `declare -x "$n"` or `local -x "$n"`, a write to such a name under `set -a`, a script the walk does not read, `bash -a`, `bash -o` with an option name the walk does not know (which may be `allexport`), or a start whose rest is unknown; `env -i` makes it `'unset'` again. Every shell starts with IFS set to the default, so `export IFS` exports ` \t\n`; zsh passes on the IFS its own environment gave, as given, until the line exports IFS, and then gives it as maybe unset. A variable a function's `local` hides gives the caller's export where the local is not exported or is unset, as bash 5.3 builds the environment from every variable context. The start environment takes the same `Environment`, so a host can say a variable may be unset at the start, or that it does not know the rest (`{ variables: new Map(), rest: 'unknown' }`), and feed a place's `environment` into a later walk unchanged.
- `command.assignments` lists the command's own `NAME=value` prefix. `NAME=` has the empty known word, whose `node` is an empty sh-syntax `Word` at the end of the assignment: mvdan/sh gives that assignment no value node.
- `command.redirects` lists each redirection with its file descriptor, the operator as written (`>&`, `>>`, `<<<`, `&>`) and the target word. `command.stdin` is the text of the heredoc or here-string that the command's last redirection of fd 0 feeds it, or `null`.
- `command.stdout` is `'redirected'` when the command's stdout goes to a pipe, a file, or a `$( )`, backticks or `<( )`; else `'inherited'`.

## Read a word

A `Word` is a `KnownWord` (`value`: the text after quote removal and the expansions the walk resolves: `~`, `$HOME`, a variable assigned before) or an `UnknownWord` (an expansion the walk cannot resolve). Both carry `text`: the word after quote removal, with unresolved expansions as written, and `node`: the sh-syntax `Word`.

## Call → what happens underneath

| Call                                                                                                                            | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await ShellParser.load()`                                                                                                      | `import.meta.resolve('sh-syntax/main.wasm')` from the package's module, `readFile`, `WebAssembly.compile`, then `new ShellParser(module)`. A missing package or file throws as Node gives it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `new ShellParser(module)`                                                                                                       | sh-syntax `sync` `getProcessor(module)`: a new `WebAssembly.Instance` of the module and a started Go runtime. No file is read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `shell.parse(text, 'zsh')`                                                                                                      | `processor(text, { variant: LangVariant.LangZsh })` on the parser's Go runtime. A `ParseError`, or a `ShSyntaxError` with `ErrorCode.Language`, becomes `ShellSyntaxError`. Any other throw drops the runtime, so the next parse starts a new one from the same module, then propagates unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `line.walk(start)`                                                                                                              | A generator over `file.stmts`. It keeps a scope (folder, variables, exports, aliases, arrays, functions, EXIT traps) per path, the way bash keeps it: a subshell, each side of a pipe and a command sent to the background get a copy (zsh runs the last side of a pipe in this shell). Each branch is walked from the scope where it forks, and where paths meet their scopes join, as ShellCheck's and Semgrep's dataflow do (ADR 0008): a folder, variable, array or nameref target that two paths give two values is unknown, a variable that one path exports or sets and another does not is maybe unset in the environment (ADR 0010), and the shell may run an EXIT trap that any path set. The branches are `if`, each `elif` and `else` and the path where no branch runs; each `case` item, the path where no pattern matches (none past a `*` alone), `;&` and `;;&`; and the right side of `&&` (on the paths where the left side passed) and `\|\|` (where it failed). `exit` ends its path, `return` too inside a function and `break N` and `continue N` inside a loop, which bash ignores elsewhere, unless `enable -n` or a script the walk does not read (`source`, eval text it does not know) may stand in place of the builtin; on the paths where a command fails (after `\|\|`, in an `else` or an `until` body, after `!`) a folder it changed is unknown, as a `cd` that fails stays where it was; the shell's EXIT traps run from the scope of every path that ends it. A `for NAME in WORD…` body is walked once for each field of words the walk knows, in order, with NAME set to it. Any other loop (another list, `while`, `until`, a C-style `for`, `select`, zsh `repeat`) is first walked silently, pass after pass, each joining the scope it goes round with into the scope at its head, until a pass changes nothing (the fixpoint of ShellCheck's and Semgrep's dataflow, ADR 0009); then one pass from that scope yields the commands, its condition and a C-style `for`'s arithmetic included. A silent pass reads eval, alias and source texts, which change this shell, and starts no nested shell; past 16 passes the scope at the head is unknown, and the passes go on until the exports, EXIT traps and aliases stop changing too. A loop in a loop starts each fixpoint from the scope it reached on the pass before, so nested loops cost about one walk of each body per pass. A function is walked at each call, not where it is declared (ShellCheck's rule, ADR 0009): its body runs with the caller's folder, variables and EXIT traps and the call's stdin, as bash read it at the declaration (with the aliases defined then), and a function that is never called yields nothing. It runs in place of a builtin or program of its name, wrappers (`sudo`, `env`, `timeout`, `npx`, `command`, `builtin`) and the clauses `export`, `declare`, `local`, `typeset`, `readonly` and `let` included, unless `command`, `builtin` or a wrapper stands before the word, or the shell finds the builtin first: sh, dash and mksh each POSIX special builtin (`exit`, `eval`, `trap` and the others; mksh `local` too), zsh `export`, `readonly`, `typeset`, `local` and `declare`. The call's own assignments (`x=git f`) hold in the body, exported, until it returns; `unset -f NAME` removes it, `unset NAME` too when no variable has the name, and `enable NAME` gives a builtin back after `enable -n`. `local`, and `declare` without `-g`, in a function hide the caller's variable until the call returns; `local "$n"` of a name the walk does not know may hide any, so after the return each variable is what it was then or what the call left, unknown where the two differ; bash and sh refuse `local` outside a function. `declare "$n=v"` writes the variable n names, and a word the walk does not know there may write any. `set -a` (`set -o allexport`) exports each variable and function written after it, and `unalias` removes an alias for the lines read after it. `export -f` (or `declare -fx`) gives it to a nested bash or sh through `BASH_FUNC_NAME%%`, whose text the walk does not give; a function whose body the walk cannot read (two paths declared it with two bodies, the environment exported it) is an unwalked script, and the scope after its call is unknown, as after 8 calls one in another (a function that calls itself), and after it any word on a later line may be an alias. A script the walk does not read that runs in this shell (an `eval` or `source` text, an alias text it does not know, a program word it does not know, which may name `cd` or `eval`) leaves every fact unknown, may exit, return or leave the loops around it, and may have declared a function of any name, so each later call also leaves the scope unknown. |
| a `CallExpr`                                                                                                                    | The words get their values; a known array in the program's place is read again as text, and an alias there is walked as written and read again as text; the wrapper table takes off wrappers; `cd`, `pushd`, `popd`, `unset`, `alias` change the scope; `read`, `mapfile`, `readarray`, `getopts`, `printf -v`, `let`, an assignment, `++` or `--` in `(( ))` or `$(( ))`, a `${x:=v}` that may assign leave those variables unknown, or give the value when the walk knows it (`read x <<< git`, `(( x = 7 ))`); `declare -n r=x` makes a write to `r` write `x`, and a nameref whose variable the walk does not know leaves every variable unknown when it is written, until `declare +n r` makes `r` a plain variable that holds the name; `a[i]=v` writes one element (`$a` reads element 0) at a decimal index, and an index of any other form leaves the array unknown; `a+=v` and `a+=(v)` append; after `declare -i n`, a write to `n` is evaluated as arithmetic, so a value other than a decimal integer leaves `n` unknown, until `declare +i n` or `unset n`. bash evaluates the value of a variable that arithmetic reads as an expression (`y='x=5'; (( y ))` sets `x`): in `(( ))`, `$(( ))`, `let`, a C-style `for`, the sides of `[[ -eq ]]` and the others, an index (`a[i]`, `unset 'a[i]'`, `read 'a[i]'`, `[[ -v a[i] ]]`) or an offset, a read of a value the walk does not know to be a number (or a name whose value is one) leaves every variable unknown; `eval` text and `trap`'s action are walked in the same shell, an EXIT trap's as that shell (or subshell) exits, from the scope it ends with; a later `trap ACTION EXIT` replaces the trap on its path, and `trap - EXIT` or `trap '' EXIT` clears it. A compound command (`{ }`, `( )`, `if`, `while`, `until`, `for`, `case`) gives its stdin, or what a pipe writes into it, to each shell in it. A `$(( ))` of decimal integers and known variables joined by `+ - * / %` gets its value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `bash -c 'x'`, `sh <<EOF`, `ssh host cmd`, `docker exec c sh -c x`, `docker compose exec s x`, `watch x`, `find -exec`, `xargs` | The script is parsed in the variant of that program (`bash`, `sh`→`posix`, `dash`→`posix`, `zsh`, `ksh`/`mksh`→`mksh`) and walked at depth + 1 (find and xargs: same depth, a child process). `ssh` and `docker` give a `RemotePlace`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `break` in the `for…of`                                                                                                         | The generator's `return()` runs; no more scripts parse.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Errors

| Error              | When                                                                                                                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ShellSyntaxError` | The text, or a nested script, is not in its shell variant: an unclosed quote, `${(f)x}` in bash, `${!x}` in zsh. `line` and `column` count from 1, as mvdan/sh's messages do, and `reason` is mvdan/sh's message without its place. A guard refuses the command; a counter skips the line. |
| any other error    | The parser's Go runtime or the walk failed (a `RangeError` from a stack overflow on a deep tree, a wasm memory error). It says nothing about the text. The package does not wrap it. After such a throw the next parse starts a new Go runtime from the parser's module.                   |

## What the package does not do

- **It does not quote or join words.** npm `shlex` (`quote`, `join`, `split`) does that (step 1 verdict, 22/22 round-trip probes).
- **It does not decide whether a command is allowed.** A git mutation, a `sed -i`, a filtered close-check, the subcommands of agent-backlog: each host decides on the commands that the walk gives.
- **It does not read a program's own option grammar.** git's `-C`, `-c`, `--git-dir` before the subcommand (three copies in agent-plugin, step 1 K3), node's `-e`: the knowledge is git's or node's, not the shell's. The package runners `npx`, `npm exec`, `npm x`, `pnpx`, `pnpm exec`, `pnpm dlx` and `bunx` are the exception that Ezz ruled on 2026-12-16 (D6): they are wrappers. See [ADR 0006](./docs/adr/0006-the-wrapper-table-holds-only-programs-whose-synopsis-runs-the-command-after-their-options.md).
- **It does not run anything.** It never spawns a shell, reads `PATH`, or resolves a program to a file. mvdan's `interp` and `expand` run and expand; this package reads.
- **It does not read the machine.** `home`, the start folder and the start environment are inputs ([ADR 0004](./docs/adr/0004-the-start-folder-home-and-environment-are-inputs-with-no-default.md)). It never calls `os.homedir()` or reads `process.env`.
- **It does not read the bash of just-bash.** deepagents' sandbox guards parse with just-bash, the shell that runs their commands (step 1 K2).

## Owner table

| Job                                                                                                                                                                                                                         | Who can know it                                                                                                                                                                             | Owner                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Parse text in bash, POSIX sh, mksh or zsh                                                                                                                                                                                   | the grammar of each shell                                                                                                                                                                   | npm `sh-syntax` (mvdan/sh), #7492                                              |
| The simple commands of a line, in run order, with nested `-c`, heredoc-to-shell, `eval`, alias, array, `env -S` scripts                                                                                                     | how bash runs a line (bash(1) SHELL GRAMMAR, EXPANSION)                                                                                                                                     | `@zukhruf/shell`                                                               |
| The program word behind `env`, `timeout`, `gtimeout`, `nice`, `nohup`, `sudo`, `time`, `exec`, `command`, `builtin`, `noglob`, `nocorrect`, `caffeinate`, `setsid`, `stdbuf`, `flock`, `ionice`, `chroot`, `doas`, `script` | each wrapper's getopt_long grammar, generated from its owner's pinned source (`scripts/grammars.ts`); hand grammars for the builtins                                                        | `@zukhruf/shell`                                                               |
| The commands that `find -exec`, `xargs`, `ssh` (and its `ProxyCommand`), `docker run/exec`, `docker compose exec/run`, `watch`, `su -c`, `trap` run                                                                         | the grammars of xargs, ssh, watch and su from their owners' pinned sources; find(1), ssh_config(5), docker run(1); bash(1) `trap`                                                           | `@zukhruf/shell`                                                               |
| The folder after `cd`, `pushd`, `popd`, `env -C`, `sudo -D`                                                                                                                                                                 | bash builtins; env(1); sudo(8)                                                                                                                                                              | `@zukhruf/shell`                                                               |
| The environment a program starts with (`export`, prefix assignments, `env -i/-u`)                                                                                                                                           | bash(1) ENVIRONMENT; env(1)                                                                                                                                                                 | `@zukhruf/shell`                                                               |
| The home folder, the start folder, the start environment                                                                                                                                                                    | the host (the agent's hook input, a transcript's record)                                                                                                                                    | each host passes them                                                          |
| Quote, join and split words                                                                                                                                                                                                 | the POSIX quoting rules                                                                                                                                                                     | npm `shlex`                                                                    |
| git's subcommand behind `-C`, `-c`, `--git-dir`                                                                                                                                                                             | git(1)                                                                                                                                                                                      | the hosts (agent-plugin, 3 copies; a strike-3 item of its own)                 |
| `npx`, `npm exec`/`npm x`, `pnpx`, `pnpm exec`/`pnpm dlx`, `bunx` run a package binary                                                                                                                                      | npm's own parser for `npx` and `npm exec` (`nopt` over `@npmcli/config`'s definitions), and only npx's pre-pass copied ([copy ledger](./docs/copied-from-npm.md)); each other runner's docs | npm's packages for npm's options; `@zukhruf/shell` for the table (decision D6) |
| Refuse a git mutation, `sed -i`, a kill by pattern, a filtered close-check                                                                                                                                                  | Ezz's policy                                                                                                                                                                                | agent-plugin shell-guard                                                       |
| Count agent-backlog subcommands, find the tests a session ran, name the programs of failed commands                                                                                                                         | each app's domain                                                                                                                                                                           | agent-backlog eval and sqlite-bench, housekeeping, ezzs-way                    |

## Now, later, never

| Now (first release)                                                                                                                                                                                                                                                | Later (when a consumer needs it, and leaders show the shape)                                                                                            | Never                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `ShellParser`, `parse`, `walk`, the item types, `Word`, `ShellSyntaxError`                                                                                                                                                                                         | A `printf`/`echo` text model beyond today's (`literalOutput`: `cat` heredoc, `echo` words, `printf '%s'`)                                               | Quoting, joining, splitting (npm `shlex`)                     |
| The wrapper table of `shell-lex.ts` (13 wrappers + `find`, `xargs`, `ssh`, `docker`, `watch`), `npx`, `npm exec`, `npm x`, `pnpx`, `pnpm exec`, `pnpm dlx`, `bunx` (D6), and `setsid`, `stdbuf`, `flock`, `ionice`, `chroot`, `doas`, `script`, `su -c` (ADR 0006) | Field splitting and globbing of the arguments (mvdan `expand.Fields`) when a host needs argv as the shell would build it; the program word is split now | Running a command, an interpreter (mvdan `interp`, just-bash) |
| The scope: folder, variables, exports, aliases, arrays, functions                                                                                                                                                                                                  | Other variants that mvdan/sh adds (`LangBats`)                                                                                                          | A verdict on a command (allowed, mutating, safe)              |
| Nested scripts to a depth of 4 (shell-lex's `NESTED_DEPTH`)                                                                                                                                                                                                        | Language-specific script readers (node `-e`, python `-c`) — they are other languages                                                                    | git, npm or node option grammar                               |

## Changes a caller sees

The source of the move is agent-plugin `apps/coding/hooks/shell-guard/shell-lex.ts`. Each row is a change against its exports, which `shell-traps.ts` and `block-git-mutation.ts` import.

| #   | Before (`shell-lex.ts`)                                                                                                                                                                                                                                                                                                                 | After (`@zukhruf/shell`)                                                                                                                                                                                                                                                                                    | Cost                                                                                                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `walkCommands(command, variant, cwd, visit, onScript)` with a visitor that returns a value to stop, and the result `Walk<T>` = `stopped` / `finished` / `UnreadableCommand` / `UnwalkedScript` (`shell-lex.ts:727`, `:780`)                                                                                                             | `shell.parse(command, variant).walk(start)`: an iterator; stop with `break`; scripts are `kind: 'script'` items                                                                                                                                                                                             | shell-traps `shellTrap` and block-git-mutation `walkGit` move from a callback chain to a `for…of`; `onScript` collectors become a branch on `kind`                                                                                                  |
| C2  | `UnreadableCommand` returned as a value, with `cause: 'syntax' \| 'failure'` (`:367`)                                                                                                                                                                                                                                                   | `ShellSyntaxError` thrown for `syntax`; any other error propagates unchanged                                                                                                                                                                                                                                | shell-traps `unreadable()` catches the error; for a non-syntax failure it gets the raw error, not `cause: 'failure'`                                                                                                                                |
| C3  | `ShellVariant = 'bash' \| 'sh' \| 'zsh' \| 'ksh'` (`:345`)                                                                                                                                                                                                                                                                              | `ShellVariant = 'bash' \| 'posix' \| 'mksh' \| 'zsh'`, mvdan/sh's names                                                                                                                                                                                                                                     | `'sh'` → `'posix'`, `'ksh'` → `'mksh'` at each call                                                                                                                                                                                                 |
| C4  | `cwd` only; `~` and `$HOME` read `os.homedir()` (`:568`, `:586`, `:1625`); the start environment is empty (`:774`)                                                                                                                                                                                                                      | `start: { cwd, home, environment }`, all required; `home: null` makes `~` an unknown word                                                                                                                                                                                                                   | each host passes `homedir()` (the hook) or `null` (a transcript read on another machine)                                                                                                                                                            |
| C5  | `Call.words: CallWord { node, text }`, where `text` is the value or else the source as written (`:648`)                                                                                                                                                                                                                                 | `program: KnownWord \| UnknownWord`, `args: Word[]`, each `KnownWord { value }` or `UnknownWord`; the item's `kind` says which program word it has                                                                                                                                                          | `call.words.map(w => w.text)` becomes `[command.name, ...command.args.map(w => w.text)]`; a check that tests `$`-text for an unknown program reads `kind`                                                                                           |
| C6  | `Call.environment` leaves out the call's own prefix and env wrapper; the host calls `processEnvironment` (`:666-670`, `:1164`)                                                                                                                                                                                                          | `place.environment` is final; `processEnvironment` is not exported                                                                                                                                                                                                                                          | block-git-mutation drops `callWords` + `processEnvironment` (`block-git-mutation.ts:1255`, `:1396`)                                                                                                                                                 |
| C7  | `machine: 'local' \| 'other'` beside `cwd` and `environment` that mean nothing for `other` (`:655`)                                                                                                                                                                                                                                     | `place: LocalPlace \| RemotePlace`                                                                                                                                                                                                                                                                          | `call.machine === 'other'` becomes `command.place.kind === 'remote'` (shell-traps `:319`)                                                                                                                                                           |
| C8  | `filtered: boolean` (`:673`)                                                                                                                                                                                                                                                                                                            | `stdout: 'inherited' \| 'redirected'`                                                                                                                                                                                                                                                                       | rename at each read (shell-traps `:1725`)                                                                                                                                                                                                           |
| C9  | none: hosts re-read the wrapper words from `stmt.cmd.args` (shell-traps `argTexts` `:819`, `killTimeoutAroundRunner` `:499`; block-git-mutation `callWords` `:1255`)                                                                                                                                                                    | `wrappers`, `assignments`, `redirects`, `stdin` on each command                                                                                                                                                                                                                                             | the re-reads go                                                                                                                                                                                                                                     |
| C10 | since agent-plugin 7580a7c (#8665), 2bedd7d (#8706) and 10dafe6 (#8726), shell-lex gives an `UnwalkedScript` (`reason: 'depth' \| 'unknown-text' \| 'unknown-option' \| 'unknown-program'`), which shell-traps and block-git-mutation refuse; `'unknown-program'` is a program word that brace expansion, a glob or an IFS could change | an `UnwalkedScript` item with `reason: 'depth' \| 'unknown-text' \| 'unknown-option'`, also for the texts and options of [Walk the simple commands of a line](#walk-the-simple-commands-of-a-line), and an `UnknownProgramCommand` item (`kind: 'unknown-program'`) for a program word the walk cannot name | shell-traps and block-git-mutation map their `'unknown-program'` refusal onto `item.kind === 'unknown-program'` when they move (#6301)                                                                                                              |
| C11 | `wordValue`, `scriptText`, `stdinScript`, `processEnvironment`, `parseCommand` exported (`:438`, `:574`, `:602`, `:1164`, `:1667`)                                                                                                                                                                                                      | not exported: their results are fields (`Word.value`, `Word.text`, `command.stdin`, `place.environment`); `ShellParser#parse` replaces `parseCommand`                                                                                                                                                       | shell-traps `trap(script)` reads sh-syntax nodes of a `Script` with its own `wordValue` calls → it reads `Word`s through `script.word(node)` (D4)                                                                                                   |
| C12 | `sh-syntax` is a dependency of agent-plugin shell-guard, which copies `main.wasm` beside its bundle (`sh-wasm.ts`, `build.ts`)                                                                                                                                                                                                          | `sh-syntax` is a dependency of `@zukhruf/shell`; the host compiles `main.wasm` and gives the module to `new ShellParser(module)` (ADR 0007)                                                                                                                                                                 | shell-guard's `sh-wasm.ts` becomes the parser it makes once; its bundle keeps `main.wasm` and the swap of `sh-syntax/sync`, and defines `require` with esbuild's banner for `nopt` and `@npmcli/config` ([Bundle the package](#bundle-the-package)) |
| C13 | none (`ShellLine.parse(text, variant)` in this package before ADR 0007)                                                                                                                                                                                                                                                                 | `new ShellParser(module).parse(text, variant)`; `ShellLine.parse` is removed                                                                                                                                                                                                                                | each caller makes one parser from the wasm it ships and keeps it                                                                                                                                                                                    |

## Decisions

Ezz ruled on each decision on 2026-12-16 ("Approve, build it"). Each decision names the changes above that it covers.

- **D1 (C1, ADR 0003).** The walk is an iterator, stopped with `break`. The visitor with `Walk<T>` goes.
- **D2 (C2, ADR 0005).** A syntax error throws `ShellSyntaxError`. No `UnreadableCommand` value is returned.
- **D3 (C3).** The variant names are mvdan/sh's: `bash`, `posix`, `mksh`, `zsh`.
- **D4 (C11, ADR 0002).** `wordValue`, `scriptText`, `stdinScript` and `processEnvironment` become fields and `Script.word(node)`. They are not exported.
- **D5 (C10, ADR 0003).** An `UnwalkedScript` is an item that each guard refuses ("Refuse them"). It is no longer a silent pass.
- **D6 (ADR 0006).** `npx`, `pnpx`, `pnpm exec` and `bunx` join the wrapper table, each read with its own options ("Join the table"). `npm exec` joins with them: npx is its short form, with the same options (npm-exec(1)), except `-p`, which `npm exec` reads as `--parseable` (npm's nopt) and only `npx` reads as `--package` (#8749, 1f9a849c).
- **D7 (C4, ADR 0004).** `home` and the start environment are required. `home` has no default.
- **D8 (C6 to C9).** The command carries its final environment, a `Place` union, `stdout`, and its wrappers, assignments, redirects and stdin. The hosts stop re-reading them from the tree.

## Who uses it

| Consumer                                                                                  | How                                                                                                                                                                                                                   | Record |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| agent-plugin `apps/coding/hooks/shell-guard/shell-lex.ts`                                 | moves here and is deleted                                                                                                                                                                                             | #6301  |
| agent-plugin `apps/coding/hooks/shell-guard/shell-traps.ts`                               | `walk` in `shellTrap`; `programWords`/`COMMAND_WRAPPERS` (`:659`, `:688`) go; the runners `npx`, `npm exec`, `npm x`, `pnpx`, `pnpm exec`, `pnpm dlx`, `bunx` are wrappers of the walk (D6), `yarn` stays a host word | #6301  |
| agent-plugin `apps/coding/hooks/shell-guard/block-git-mutation.ts`                        | `walk` in `walkGit`; `callWords` and `processEnvironment` go                                                                                                                                                          | #6301  |
| agent-plugin `apps/coding/hooks/subagents/src/shell.ts`                                   | `simpleCommands` on shell-quote (`:296`) and its `WRAPPERS` (`:47`) go; `gitSubcommand` (`:393`) stays (git grammar)                                                                                                  | #6301  |
| agent-plugin `apps/personal/skills/housekeeping/scripts/lib/session.mjs`                  | the hand lexer `simpleCommands` (`:150`), `LEADING`, `commandWords` go; `commandsIn` (`:303`) walks                                                                                                                   | #6301  |
| agent-plugin `apps/personal/hooks/ezzs-way-of-coding/rules/failures.ts`, `rules/shell.ts` | `programsOf` (`failures.ts:92`) and `shellSegments` + `COMMAND_WRAPPERS` regex (`shell.ts:12`, `:39`) go                                                                                                              | #6301  |
| agent-backlog `apps/eval/dataset/src/agent-searches.ts`                                   | moved in agent-backlog 795c81f (#8104): `backlogCommands` walks each line, and shell-quote is gone                                                                                                                    | #8104  |
| agent-backlog `apps/sqlite-bench/src/weights.ts`                                          | moved in 795c81f (#8104); ledger `docs/copied-code.md` C8 is closed                                                                                                                                                   | #8104  |

Before and after, agent-backlog `agent-searches.ts`:

```ts
// Before (agent-searches.ts:13, :305-329)
import parse from 'shell-quote/parse.js';

// backlogCall: words.findIndex((word) => basename(word) === 'agent-backlog'); query.includes(UNKNOWN)

// After
import {
  type ProgramCommand,
  ShellParser,
  ShellSyntaxError,
} from '@zukhruf/shell';

const UNKNOWN = '\u0000';
function parsed(line: string): string[][] {
  try {
    return simpleCommands(line);
  } catch (error) {
    if (Error.isError(error) && error.message.startsWith('Bad substitution'))
      return [];
    throw error;
  }
}
function simpleCommands(line: string): string[][] {
  const commands: string[][] = [[]];
  for (const entry of parse(line, () => UNKNOWN)) {
    if (typeof entry === 'string') commands.at(-1)?.push(entry);
    else if ('comment' in entry) break;
    else if (entry.op === 'glob') commands.at(-1)?.push(entry.pattern);
    else commands.push([]);
  }
  return commands.filter((words) => words.length > 0);
}

// shell: the process's one ShellParser, made as in Use it.
function backlogCommands(line: string): ProgramCommand[] {
  const commands: ProgramCommand[] = [];
  try {
    // A transcript was recorded on a machine whose home the eval does not know. The eval counts
    // calls, so it takes no exported variable or function from that machine: with rest 'unknown'
    // any program word may be an imported function, and the walk would read no call at all.
    for (const item of shell.parse(line, 'bash').walk({
      cwd: null,
      home: null,
      environment: { variables: new Map(), rest: 'unset' },
    })) {
      if (item.kind === 'program' && item.name === 'agent-backlog')
        commands.push(item);
    }
  } catch (error) {
    if (!(error instanceof ShellSyntaxError)) throw error;
  }
  return commands;
}
// backlogCall reads command.args; a query word with kind 'unknown' replaces query.includes(UNKNOWN)
```

What changes in its numbers: shell-quote does not split at `$( )`, does not read `bash -c` or `eval`, and finds `agent-backlog` anywhere in the words (`npx agent-backlog`, `echo agent-backlog`). After the move, `echo agent-backlog list` is no call, `bash -c 'agent-backlog list'` is one, and `npx agent-backlog list` is one, since `npx` is a wrapper (D6). The 14-day replay in 795c81f (#8104) measured the change: show 9,265 → 9,880 calls, update 2,870 → 2,952, add 1,569 → 1,605, done 830 → 848, list 2,911 → 2,922, list --search 1,666 → 1,675; the one line that now yields no call is a line that bash -n refuses too.

Before and after, agent-plugin `shell-traps.ts` `shellTrap` (`:1756-1792`):

```ts
// Before
const scripts: Script[] = [];
const walked = walkCommands(command, dialect, cwd,
  (call) => sedInPlace(call) ?? closeCheckFiltered(call) ?? /* … 9 more checks */ undefined,
  (script) => scripts.push(script));
if (walked.kind === 'unreadable') return unreadable(walked, dialect);
if (walked.kind === 'stopped') return walked.value;
for (const script of scripts) { const reason = trap(script); if (reason) return reason; }
return null;

// After; shell: the hook's one ShellParser, made from the main.wasm beside its bundle.
const scripts: Script[] = [];
try {
  for (const item of shell.parse(command, dialect).walk({ cwd, home: homedir(), environment: { variables: new Map(), rest: 'unset' } })) {
    if (item.kind === 'script') { scripts.push(item); continue; }
    if (item.kind === 'unwalked') return unwalked(item);           // as shellTrap does today (shell-traps.ts:1796)
    const reason = sedInPlace(item) ?? closeCheckFiltered(item) ?? /* … */ undefined;
    if (reason) return reason;
  }
} catch (error) {
  if (!(error instanceof ShellSyntaxError)) throw error;           // block-git-mutation fails closed on any throw
  return unreadable(error, dialect);
}
for (const script of scripts) { const reason = trap(script); if (reason) return reason; }
return null;
```

## The same concepts in other systems

| Concept                             | Other systems                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parse a line into a tree            | mvdan/sh `syntax.NewParser().Parse` → `*File` ([nodes.go:27](https://github.com/mvdan/sh/blob/master/syntax/nodes.go)); bashlex `bashlex.parse` → `CommandNode` list ([README](https://github.com/idank/bashlex)); PowerShell `Parser.ParseInput(input, out tokens, out errors)` ([docs](https://learn.microsoft.com/en-us/dotnet/api/system.management.automation.language.parser.parseinput)) |
| Walk a tree                         | mvdan `syntax.Walk(node, func(Node) bool)` ([walk.go:17](https://github.com/mvdan/sh/blob/master/syntax/walk.go)); sh-syntax `walk(value, enter)` (`lib/ast.d.ts:30`); bashlex `ast.nodevisitor` (`ast.py:31`)                                                                                                                                                                                  |
| Simple command                      | mvdan `CallExpr { Assigns, Args }` (`nodes.go:380`); ShellCheck `T_SimpleCommand` (`AST.hs:263`); tree-sitter-bash `command` with field `name` (`grammar.js:483`); bashlex `CommandNode`                                                                                                                                                                                                        |
| Program word behind wrappers        | ShellCheck `getCommandNameAndToken`: "If direct, return the actual command (e.g. exec in 'exec ls'). If not, return the logical command" — wrappers `busybox`, `builtin`, `command`, `run`, `exec` (`ASTLib.hs:537-562`)                                                                                                                                                                        |
| A program word not known statically | PowerShell `CommandAst.GetCommandName()`: "This command name may not be known statically, in which case null is returned" ([docs](https://learn.microsoft.com/en-us/dotnet/api/system.management.automation.language.commandast.getcommandname)); ShellCheck `getCommandName :: Token -> Maybe String`                                                                                          |
| A word's value, when known          | mvdan `Word.Lit()` ("the word "foo${bar}" will return """, `nodes.go:657`); `expand.Literal(cfg, word)` with `Config.Env` ("If nil, there are no environment variables set", `expand.go:33-46`)                                                                                                                                                                                                 |
| Fail closed beyond plain commands   | Codex `try_parse_word_only_commands_sequence` returns `None` on any node kind outside its list (`codex-rs/shell-command/src/bash.rs:29`)                                                                                                                                                                                                                                                        |

## Why not an npm package

From the step 1 catalog (2026-12-16): `sh-syntax` gives the tree and `walk`, and no simple-command or wrapper reading. `shell-quote` `parse` expands `$HOME` to `""` with no env and accepts an unclosed quote. `unbash` is bash only. `just-bash` is a whole interpreter (75 packages, 21.6 MB) and the right parser only where it also runs the command. tree-sitter-bash gave a wrong tree with no error for 20.7% of 123,110 real commands (#7492). None of them has a wrapper table or a scope.

## API

```ts
import type {
  BinaryCmd,
  File,
  Stmt,
  Redirect as SyntaxRedirect,
  Word as SyntaxWord,
} from 'sh-syntax';

/** mvdan/sh's languages. */
export type ShellVariant = 'bash' | 'posix' | 'mksh' | 'zsh';

/** The text is not in its shell variant. */
export class ShellSyntaxError extends Error {
  readonly name: 'ShellSyntaxError';
  /** The text that did not parse: the line, or a nested script. */
  readonly text: string;
  readonly variant: ShellVariant;
  /** From 1. */
  readonly line: number;
  /** From 1. */
  readonly column: number;
  /** mvdan/sh's message, without its place. */
  readonly reason: string;
}

/** Where the line starts. No field has a default (ADR 0004). */
export interface Start {
  /** The folder the line starts in; null when not known. */
  readonly cwd: string | null;
  /** The home folder for `~` and `$HOME`; null when not known. */
  readonly home: string | null;
  /** The exported variables the shell starts with, as a place's environment gives them (ADR 0010). */
  readonly environment: Environment;
}

/** mvdan/sh's parser on a Go runtime started from the host's module of sh-syntax's main.wasm. */
export class ShellParser {
  /** A parser from the main.wasm of the sh-syntax installed beside the package. */
  static load(): Promise<ShellParser>;
  constructor(module: WebAssembly.Module);
  parse(text: string, variant: ShellVariant): ShellLine;
}

/** A line that a ShellParser parsed; its walk parses nested scripts with that parser. */
export class ShellLine {
  readonly text: string;
  readonly variant: ShellVariant;
  readonly file: File;
  walk(start: Start): Generator<Reached, void, undefined>;
}

export type Reached =
  Script | ProgramCommand | UnknownProgramCommand | UnwalkedScript;

export interface KnownWord {
  readonly kind: 'known';
  readonly value: string;
  readonly text: string;
  readonly node: SyntaxWord;
}
export interface UnknownWord {
  readonly kind: 'unknown';
  readonly text: string;
  readonly node: SyntaxWord;
}
export type Word = KnownWord | UnknownWord;

export interface Script {
  readonly kind: 'script';
  readonly stmts: readonly Stmt[];
  readonly text: string;
  readonly variant: ShellVariant;
  /** 0 for the line; +1 for each shell that a command starts. eval, trap's action, alias, an array in the program's place and env -S keep the depth. */
  readonly depth: number;
  readonly place: Place;
  /** The Word of a node of this script, with what the walk knew at its start. */
  word(node: SyntaxWord): Word;
}

/** Set to this value on every path into the command. */
export interface SetValue {
  readonly kind: 'set';
  readonly value: string;
}
/** Set on every path, to a value the walk does not know. */
export interface UnknownValue {
  readonly kind: 'unknown';
}
/** Set on some paths and not on others. */
export interface MaybeUnsetValue {
  readonly kind: 'maybe-unset';
}
/** What an environment holds for a variable it names (ADR 0010). */
export type EnvironmentValue = SetValue | UnknownValue | MaybeUnsetValue;
/** `{ variables: new Map(), rest: 'unset' }` is a clean start. */
export interface Environment {
  readonly variables: ReadonlyMap<string, EnvironmentValue>;
  /** What each name `variables` does not hold is: unset, or unknown once a name the walk does not know may be exported. */
  readonly rest: 'unset' | 'unknown';
}

export interface LocalPlace {
  readonly kind: 'local';
  readonly cwd: string | null;
  /** What the program starts with: exports, the prefix NAME=value, each env wrapper, BASH_FUNC_NAME%%. */
  readonly environment: Environment;
  /** The shell variables at the command, exported or not. */
  readonly variables: ReadonlyMap<string, string | null>;
}
export interface RemotePlace {
  readonly kind: 'remote';
  readonly via: 'ssh' | 'docker';
}
export type Place = LocalPlace | RemotePlace;

export interface Wrapped {
  readonly name: string;
  readonly words: readonly Word[];
}
export interface Assignment {
  readonly name: string;
  readonly value: Word;
}
export interface Redirection {
  readonly fd: number | null;
  readonly op: string;
  readonly target: Word | null;
  readonly node: SyntaxRedirect;
}

export type PathFrame =
  | {
      readonly kind: 'list';
      readonly list: readonly Stmt[];
      readonly index: number;
    }
  | {
      readonly kind: 'binary';
      readonly cmd: BinaryCmd;
      readonly side: 'x' | 'y';
    };
export interface Substitution {
  readonly stmt: Stmt;
  readonly path: readonly PathFrame[];
  readonly outer: Substitution | null;
}

interface SimpleCommand {
  readonly script: Script;
  readonly stmt: Stmt;
  readonly depth: number;
  readonly place: Place;
  readonly assignments: readonly Assignment[];
  readonly wrappers: readonly Wrapped[];
  readonly args: readonly Word[];
  readonly redirects: readonly Redirection[];
  readonly stdin: string | null;
  readonly stdout: 'inherited' | 'redirected';
  /** watch runs it again and again. */
  readonly repeated: boolean;
  readonly path: readonly PathFrame[];
  readonly substitution: Substitution | null;
}
export interface ProgramCommand extends SimpleCommand {
  readonly kind: 'program';
  readonly program: KnownWord;
  /** The base name: /usr/bin/git is git. */
  readonly name: string;
}
export interface UnknownProgramCommand extends SimpleCommand {
  readonly kind: 'unknown-program';
  readonly program: UnknownWord;
}
export interface UnwalkedScript {
  readonly kind: 'unwalked';
  readonly reason: 'depth' | 'unknown-text' | 'unknown-option';
  /** The command that would run the script (eval, bash -c, ssh…). */
  readonly by: ProgramCommand;
}
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-shell-is-a-zukhruf-package-that-walks-the-mvdan-sh-tree-into-simple-commands.md): shell is a zukhruf package that walks the mvdan/sh tree into simple commands.
- [ADR 0002](./docs/adr/0002-a-word-is-known-or-unknown-and-a-command-whose-program-word-is-unknown-is-its-own-type.md): a word is known or unknown, and a command whose program word is unknown is its own type.
- [ADR 0003](./docs/adr/0003-the-walk-is-an-iterator-that-yields-each-script-each-command-and-each-script-it-does-not-read.md): the walk is an iterator that yields each script, each command and each script it does not read.
- [ADR 0004](./docs/adr/0004-the-start-folder-home-and-environment-are-inputs-with-no-default.md): the start folder, home and environment are inputs with no default.
- [ADR 0005](./docs/adr/0005-a-text-not-in-its-variant-throws-shellsyntaxerror-and-any-other-failure-propagates.md): a text not in its variant throws ShellSyntaxError, and any other failure propagates.
- [ADR 0006](./docs/adr/0006-the-wrapper-table-holds-only-programs-whose-synopsis-runs-the-command-after-their-options.md): the wrapper table holds only programs whose synopsis runs the command after their options.
- [ADR 0007](./docs/adr/0007-the-host-supplies-the-parsers-wasm-and-a-broken-runtime-restarts-from-it.md): the host supplies the parser's wasm, and a broken runtime restarts from it; `ShellParser.load()` compiles the installed one for a host that runs from node_modules.
- [ADR 0008](./docs/adr/0008-the-walk-joins-its-scope-at-every-merge-point-in-the-flat-lattice-of-shellcheck-and-semgrep.md): the walk joins its scope at every merge point, in the flat lattice of ShellCheck and Semgrep.
- [ADR 0009](./docs/adr/0009-the-walk-reaches-a-fixpoint-in-loops-and-walks-functions-at-their-calls.md): the walk reaches a fixpoint in loops and walks functions at their calls.
- [ADR 0010](./docs/adr/0010-the-environment-gives-each-variable-as-set-unknown-or-maybe-unset.md): the environment gives each variable as set, unknown or maybe unset, and every other name as unset or unknown.

## Layers

```
host verdicts      shell-guard (refuse), subagents (refuse), housekeeping (count tests), ezzs-way (diagnostics), agent-backlog (count)
                   ─────────────────────────────── depends on ↓
@zukhruf/shell     ShellParser.parse ─ walk: scope · wrapper table · nested-script readers · Word values
                   ─────────────────────────────── depends on ↓
sh-syntax          mvdan/sh (Go → WebAssembly): parse, walk, the node types
```
