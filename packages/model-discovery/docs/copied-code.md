# Copied code

This package keeps two copies of code inside itself, each listed below with its places. Two places inside one package count as two (root ADR 0001, rule 2): each copy stays a copy until a third place needs the same knowledge.

## Copies in source files

**The read of a server's `/v1/models` and the findings it yields (source code).**

- Places: `discover` and `#ask` of `LlamaCppRouter` in `src/llama-cpp-router.ts` (source), and `discover` and `#ask` of `Omlx` in `src/omlx.ts` (copy, unit 2 of #8876, Departure 17(f) of the README).
- Same: the origins of the endpoint asked at once (`ErrGroup.map`), each GET within 2 s on the clock; `server-unreachable` for `ECONNREFUSED`, `ECONNRESET`, `UND_ERR_SOCKET` and `TimeoutError`; nothing listed for an answer that is not HTTP (undici's `HTTPParserError`), not a 2xx, not JSON or not the schema; any other failure propagates, and an abort rejects with the signal's reason.
- Changed: each copy parses its own server's list with its own schema and maps each entry to a served model in its own way: `LlamaCppRouter` reads `status.value`, `status.failed`, `--model`/`-m` and a preset; `Omlx` has only `id`, so its status is `unreported` and a path id is a model folder.
- Why two copies: the read was first extracted as `served()` at its second place only to clear copy-check, which the Rule of Three does not allow (Ezz, 2026-12-17). The planned `LmStudio` and `Ollama` discoverers read other paths with other schemas; when one of them is built, it is the third place, and the read moves into one module designed then, which every copy uses.
- A fix to one copy is made in both, and the commit names both files. A third place extracts the read.

## Copies in test files

**The `ss` and `ps` stand-ins that a test puts first on the PATH (test code).**

- Places: `standIns` of `src/process-listeners.test.ts` (source), and `listeningEnv` of `src/served.test.ts` (copy, unit 2 of #8876).
- Same: an `ss` that prints the given `ss -ltnpH` lines, and a `ps -o pid=,ppid= -p` that prints the parent of each asked pid it knows and exits with 1 when one is missing, each written as a Node script with a shebang into a `bin` folder of a temporary folder.
- Changed: `standIns` also writes an `lsof` that checks its arguments and cuts a command to 9 characters without `+c 0`, takes an exit code for each tool, and can make `ps` wait on a connection; `listeningEnv` writes only what a listening endpoint on Linux needs.
- A fix to one copy is made in both, and the commit names both files. A third test file that needs the stand-ins extracts them.
