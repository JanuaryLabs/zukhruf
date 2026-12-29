# The package renders the unit file itself, and each string is literal

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "a program of systemd … gets each word, variable, line of input and credential as it is written", "systemd … reads each value back as it is written", "a service file has its sections in one order, its keys by name, and a line for each value of a list" in `src/render.test.ts`; and "the words of the template keep their specifiers, and each value is literal" in `src/values.test.ts`. The others are deleted. No test gives each key of the table to a real systemd any more.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, from the source of systemd 263 and 259, tests on both versions, and the source of the tools below.

A caller gives the package strings from other places: a path, a password, a sentence. In a unit file, some characters of such a string have a meaning for systemd. The meaning depends on the place:

- **A `%` begins a specifier, but not in each key.** In a command, systemd replaces specifiers in the path of the program and in each word after it (`config_parse_exec()` in [`src/core/load-fragment.c` of v263](https://github.com/systemd/systemd/blob/v263/src/core/load-fragment.c), lines 1029 and 1097; v259, lines 973 and 1041). In `OpenFile` it replaces none, so a second `%` there would be a part of the path.
- **A `$` begins a variable in the words of a command, but not in the path of its program.** systemd gives only the words of the command to `replace_env_argv()` (`src/core/exec-invoke.c`, v263 line 7670, v259 line 6408), and there `$$` is one `$` (`src/basic/env-util.c`, v263 line 741, v259 line 740). The first of these words is the name that the program sees as its own. When the file gives no name, it is that path, so a `$` can change the name and not the path.
- **In `Environment` a `$` is only a `$`.** systemd.exec(5): "the "$" character has no special meaning". A `%` still begins a specifier there.
- **Quotes, `\`, spaces and line ends** have rules of their own, which also differ from key to key.

So one rule of escaping for the whole file is wrong. The caller cannot know the rule of each key, and a wrong one can change the value with no message.

## Decision

The package writes the text of the unit file itself, and each plain string is literal: systemd reads the same characters back. `render` in `src/render.ts` does it, with one encoder for each kind of value.

- **`%` becomes `%%` only where systemd expands specifiers.** Where it expands none, such as in `OpenFile` and `RestrictNetworkInterfaces`, the `%` stays one.
- **`$` becomes `$$` in each word after the program.** The path of the program keeps its `$`. When the `$` in that path would change the name that the program sees, the renderer writes the name too, with the prefix `@` and each `$` doubled.
- **`$` stays one in `Environment`.**
- **The renderer writes the quotes and the escapes that the key takes.** So a newline is right in an argument and in a value of `Environment`: it is `\n` in the file.
- **What systemd should replace is a value of its own kind, never a string.** `` specified`%h/${name}` `` is a text with specifiers: its words are systemd's, and each `${value}` in it is literal. In a command, `{ variable: 'NAME' }` is the value as one argument, and `{ variables: 'NAME' }` is the value split at its spaces.

A few values have no spelling that systemd reads back. [ADR 0005](./0005-a-type-refuses-what-it-can-say-systemd-reports-what-it-reports-and-a-rangeerror-stops-a-value-that-systemd-would-lose-or-fail-on-without-naming-its-key.md) says which values the package refuses.

## Considered Options

- **`@ac-kit/format-systemd` for the escaping.** It has the same rules for `%` and `$`, also for the path of the program. But it refuses each control character, so also a newline and a tab in an argument, which systemd reads from `\n` and `\t`. It covers commands, `Environment`, keys with one path, and unit names, and not the other kinds of value. Its first release was on 2026-12-02, and 0.1.2 was the newest on 2026-12-25.
- **Plain strings that go into the file as they are, as in `systemd-ts` 263.0.0.** Each caller must then know the rule of each key. In a command, a `%h` or a word `$HOME` that nobody escaped changes its meaning: systemd puts the home folder or the value of the variable there. A `100%` arrives as it is, because systemd keeps a `%` at the end of a string, and also one before a character that is not a letter, a digit or `%` (`specifier_printf()` in [`src/shared/specifier.c` of v263](https://github.com/systemd/systemd/blob/v263/src/shared/specifier.c), lines 78 to 100; the same lines of v259).
- **`%%` in every key.** Where systemd expands no specifier, the value would have two.
- **`$$` in every word of a command, as `command()` of `@james-pre/systemd` 0.2.0 does.** systemd reads no variable in the path of the program, so it would look for a path with two.

## Consequences

- A caller passes a string from any source and escapes nothing. A `%h` in a plain string is the two characters `%h`, and not the home folder.
- A caller who wants a specifier or a variable says so with `specified` or `{ variable }`. `$HOME` in a plain argument is a text.
- With `{ shell, script }`, systemd changes no `$` of the script. The shell reads its `$` and its quotes, as the caller of a shell expects.
- The package has to know, for each kind of value, whether systemd expands specifiers and which quotes and escapes it takes. A key of a new kind needs this answer before the package can write it.
- An assignment, such as a `--property=` of systemd-run(1), is read by other rules. systemd expands no specifier there, so `src/assignment.ts` writes one `%`, and a `specified` does not compile.

## Confirmation

- **A real systemd, 263 and 259.** `src/render.test.ts`, "a program of systemd … gets each word, variable, line of input and credential as it is written": 50 strings, among them `100%`, `%h`, `$HOME`, `${HOME}`, `$$`, both quotes, a newline, a `\` at the end and 100,000 characters, arrive exactly as arguments and as values of `Environment`. The same test starts a program at `/srv/${V}$$/no%de`, which sees that path as its own name, and compares what `specified`, `{ variable }`, `{ variables }` and a script give.
- `src/render.test.ts`, "systemd … reads each value back as it is written": paths, images, folders and other values over D-Bus, on both versions. `OpenFile` keeps its one `%`.
- **The text alone.** `src/render.test.ts`, "a service file has its sections in one order, its keys by name, and a line for each value of a list" (`5$ 100%` is `"5$$ 100%%"`) and "a value with a sign of its key is written so that systemd reads it as it is" (a `$` in the name of the program). `src/values.test.ts`, "the words of the template keep their specifiers, and each value is literal". `src/systemd-run.test.ts`, 'each "%" arrives as it is written', for assignments.
- **Mutants of the writers:** 291 rows ran, 273 were caught, 14 survived and 4 were not valid. A mutant that ran with and without a container has two rows. Caught in this area: a `$` that is not doubled, a `%` that is not doubled, a `"` with no escape, and a program with a `$` in its path that gets no name. A `%` that is not doubled in `ListenStream` survived the tests of `src/render.test.ts`, and only a test of `src/socket-file.test.ts` caught it. `src/render.test.ts` now has a row for it (`/run/%h` is `/run/%%h`) and a value for it (`/run/%b%b%b%b`) in the live test "systemd 263 takes the text of each key, for values of its type", and both catch the mutant.
- **Other tools, read on 2026-12-25:** [`@ac-kit/format-systemd` 0.1.2](https://cdn.jsdelivr.net/npm/@ac-kit/format-systemd@0.1.2/dist/format-systemd.js), lines 34 to 38 (control characters), 98 to 148 (a command) and 185 to 198 (`Environment`, where `$` stays). [`systemd-ts` 263.0.0](https://cdn.jsdelivr.net/npm/systemd-ts@263.0.0/src/main/internal.ts), `stringifyUnitValue`, lines 349 to 365: a plain string goes into the file as `String(value)`. [`@james-pre/systemd` 0.2.0](https://cdn.jsdelivr.net/npm/@james-pre/systemd@0.2.0/dist/unit.js), lines 21 to 33: `literal` and `command`, with one rule for the program and its arguments.

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
