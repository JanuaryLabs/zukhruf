# Code copied in this package

A fix in one copy goes into each copy, and the commit names each file.

**One value as one JSON line, refused when it has no JSON text (#10702, #10752, #10890).**

- Places: `append` in `src/journal.ts` and `send` in `packages/process/src/coprocess.ts` of `@zukhruf/process`. [Its ledger](../../process/docs/copied-code.md) says what is the same and what differs.
- `jsonLine` in `packages/mutex/src/lock-stores/socket/json-line.ts` of `@zukhruf/mutex` and in `packages/single-flight/src/connection/json-line.ts` of `@zukhruf/single-flight` makes the same line without the check.
- All four give `JSON.stringify` a `null` replacer, which keeps V8 off a fast path that ends the process for a flat text of 256 MiB or more (#10819, #10890). #10889 removes it when Node has the fix of V8.
- The extraction is zukhruf #10751.
