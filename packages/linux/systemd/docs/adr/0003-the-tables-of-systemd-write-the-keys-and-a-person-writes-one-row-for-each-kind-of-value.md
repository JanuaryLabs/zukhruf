# The tables of systemd write the keys, and a person writes one row for each kind of value

Tests changed on 2026-12-29 (#11961): the tests that this document names are deleted. No test reads the generated table any more: `systemd:test-network` compares it with the sources of systemd. `SAMPLES` is gone too, so a new kind needs its row in `scripts/kinds.ts` and no examples.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186.

A unit file class takes the keys of systemd under their own names, and its types refuse a value that systemd does not take. So the package needs each key, the section that has it, and the kind of its value. This is a large list, and it changes with each release of systemd:

- The types have 504 keys of systemd 263. Many keys are in more than one section, so there are 1,333 pairs of a section and a key.
- The parser table of systemd, [`src/core/load-fragment-gperf.gperf.in`](https://github.com/systemd/systemd/blob/v263/src/core/load-fragment-gperf.gperf.in), has 577 lines that each name a key. The second column of a line names the function that reads the value. For the keys of the types, this column has 171 different values: 170 functions, and `NULL` for the six keys of `[Install]`, which the manager does not read. This count leaves out `config_parse_warn_compat`. 18 of these keys have it on a second line, for a systemd that is built without what the key needs, such as seccomp or PAM.
- systemd does not refuse a unit file for a key that it does not know. It logs "Unknown key …, ignoring" and goes on ([`src/shared/conf-parser.c`](https://github.com/systemd/systemd/blob/v263/src/shared/conf-parser.c#L159-L166), v263, lines 159 to 166). An error in a list that a person typed would thus stop nothing.

systemd publishes the list itself, but no one source of it is complete. The parser table has the function of each key that the manager reads, and not the words of an enumeration. The manual pages say which keys are for users and since which version, and give no types. What a function takes, such as a time span or a list of paths, is only in the code of the function.

## Decision

The directives script, `scripts/directives.ts`, takes the keys from the sources of systemd and writes `src/directives.generated.ts`. A person decides only what no table says: how a value of each kind looks in TypeScript, and how it is written. That is one row for each kind in `scripts/kinds.ts`.

1. **The sources are pinned.** The script reads 25 files of systemd at the tag v263, and two of them also at v259, the older systemd of the tests. It holds the SHA-256 of each file, and stops when a file has another one. The words that only a program prints, such as the names of the system calls, come from systemd 263 in the image of the tests.
2. **A key is in the types of a unit type only when three things are true.** The parser table has the key in that section, the manual page of that group of keys documents it, and systemd does not ignore it in that unit type. For the last one, the script finds in `src/core/load-fragment.c` the functions that ask for `can_delegate` or `can_set_managed_oom`. Their keys are in groups of their own, `DelegateKeys` and `ManagedOOMKeys`.
3. **A kind has the name of the function that reads it.** A row of `KINDS` has the type of one value, the encoder that writes it and, for a list, what stands between the values. `KINDS` has 193 rows: 163 for one function each, and 30 for the seven functions, and `NULL`, whose keys do not all take the same value. `BY_KEY` gives the kind of each key of those seven functions and of `NULL`. For example, `config_parse_rlimit` reads `LimitCPU`, a time, and `LimitNOFILE`, a count.
4. **The other decisions of a person are in the same file.** Examples are `KEY_TYPES`, because systemd ignores a device in `Before` only, and `SYSTEM_ONLY`, the four keys that only the system manager can apply and whose page has no mark for it.
5. **The script stops at what it does not know, and writes nothing.** A documented key whose function has no row stops it. So does a line of the parser table that it cannot read, a list of words that is empty, and a function that asks for a field of a unit type that the script does not know.
6. **`npx nx run systemd:test-network` checks the result.** It runs the script with `--check`, which writes nothing. It fails when the generated file differs from what the pinned sources and `scripts/kinds.ts` give. It also fails when the newest stable systemd gives other keys.

## Considered Options

- **Write the keys by hand.** Each release of systemd makes such a list out of date, and a person must then find and type each change.
- **Only `systemd --dump-configuration-items`.** systemd(1) calls its output "a terse but complete list". It prints a word for the kind of each key, but only for the functions that `unit_dump_config_items()` lists. For each other function it prints `OTHER` ([`src/core/load-fragment.c`](https://github.com/systemd/systemd/blob/v263/src/core/load-fragment.c#L6464-L6606), v263). By that list, 432 of the 1,333 pairs are `OTHER` (read, not run). The tests use this output for what it is good at: the names of the keys.
- **Only the manual pages.** They describe a value in prose, so they give no types. Also, the one page of systemd.resource-control(5) is for several unit types, and some of them ignore a key of it, as a socket ignores `Delegate`.
- **Types for each version of systemd.** A program does not know at compile time which systemd its users have.
- **Also the names that no page documents.** The parser table has 29 of them. For 18, the parser only warns that the key has no effect. The other 11 are names such as `BindTo` and `ReadOnlyDirectories`. A key with no page has no promise to its users, so the types do not have it.
- **The tables for the keys, and one row for each kind from a person.** This option was selected.

## Consequences

- A new key of a kind that has a row needs no work by a person: a new tag and new hashes bring it. A new kind needs one row, and also its examples in `src/directives.test.ts`, because `SAMPLES` there is a `Record<Kind, Sample>` and does not compile without them.
- The types follow the newest stable systemd. An older systemd ignores a key that it does not know and says so only in a log line. `SystemdAnalyze.verify()` gives the caller that line, from the systemd of the machine where it runs. The comment of a key says since which version it exists, where its page does.
- A row can be wrong, and the script cannot see it. The tests on a real systemd have that job: they give systemd examples that each kind takes and examples that it does not take.
- `systemd:test-network` needs the network and Docker. CI runs it (`.github/workflows/check-and-test.yml`). `systemd:test` and the git hooks do not, so a change of `scripts/kinds.ts` with no new generated file can pass both. Run the target after each change of that file.
- The check of a newer release compares only what comes from the files of systemd. It does not compare the words that a program prints, because the image of the tests has the pinned release.
- The way of working is a second copy of the one in `packages/shell/scripts/grammars.ts`: pinned sources, one generated file and `--check`. [`docs/copied-code.md`](../copied-code.md) records it. A third place moves it into one home (backlog #10396).

## Confirmation

- **The keys, on real systems.** `src/directives.test.ts` compares the types with `--dump-configuration-items` of both systemds: "the generated file has each key that systemd 263 reads and a page documents, but those that it ignores, and no other", and "the generated file has each key that systemd 259 reads, but the undocumented ones, the ignored ones and those that are gone in 263".
- **The ignored keys.** "systemd 263 ignores each key that the types leave out of a unit type" gives systemd the 23 pairs of a section and a key of decision 2. "a key compiles only in the section that has it, and only with a value of its kind" shows with `@ts-expect-error` that such a key does not compile.
- **The kinds.** "systemd 263 takes each value of its kind for each key, with each word of its enumeration" and "systemd 263 complains about each value that is not of the kind of its key" give the examples to `systemd-analyze verify`. The kinds of `[Install]` have no examples there, because the manager does not read that section. "systemctl enable of systemd 263 reads each key of [Install], with more than one unit in a line" is their test. A few other kinds have no refused example, because `verify` does not judge them.
- **The older systemd.** "systemd 259 loads each service that compiles, and refuses, changes or ignores what does not" in `src/service-file.test.ts` expects "Unknown key 'RefreshOnReload' in section [Service], ignoring."
- **The script.** Tests in `src/directives.test.ts` whose titles start with "the generator" run its functions on small pieces of source. One of them, "the generator stops at a file of systemd whose SHA-256 is not the pinned one", runs the script itself and gives it another text for each file. "the check of the generated file passes for the same text, and names the first line of a changed one" and the two tests that start with "the check of the generated file names one line" are the tests of the comparison.
- **The target.** `systemd:test-network` ran on 2026-12-25 and passed (one run, exit code 0). systemd 263 was the pinned release.
- **The counts** come from the parser table of v263, with the pinned SHA-256, compared with the generated file and `scripts/kinds.ts` on 2026-12-25.
- **Mutants of the script.** 11 ran, seven in `scripts/drift.ts` and four in `scripts/directives.ts`, and the tests caught all 11. Among them: the comparison always finds no difference, an unknown function of systemd does not stop the script, and an unknown field of a unit type does not stop it. A later round ran 16 mutants of the read of the parser table, the read of the manual pages and the pins. `systemd:test-network` caught 12. Tests in `src/directives.test.ts` now catch two more: no stop at a line of the parser table that the script cannot read, and no comparison of the SHA-256. The last two, in the read of the manual pages, give the same output on the pinned pages.
- **Mutants of the decisions of a person, and their limit.** They ran as edits by hand of the generated file, not as edits of `scripts/kinds.ts` with a new run of the script. Examples are `LimitFSIZE` as a time, `Before` with no type of its own, and `DynamicUser` for any manager. The tests or the type check caught these three. So these mutants show that the tests see a wrong generated file. They do not show that a change of `scripts/kinds.ts` gives that file: only `systemd:test-network` compares the two. 11 edits of `scripts/kinds.ts` ran on 2026-12-25, and `systemd:test-network` caught all 11.
- **The line that the comparison gives.** Three mutants of it ran, and the tests of `drift()` catch all three.

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
