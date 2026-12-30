# A constant does not only rename one process.env read

Tests changed on 2026-12-30 (#11984): `no-process-env-alias.test.ts` no longer proves that the two rules report different code. The cases with their fixed text stay.

Status: Accepted 2026-12-28 (backlog #11894).

Decision-makers: Ezz, on 2026-12-28, on `const port = Number.parseInt(process.env.PORT, 10); const hostname = process.env.HOST;` in a `server.ts`: "why those are reassigned and validated again?", and then "find all such instances and fix them at once". The zukhruf session of that day decided the name, the exceptions and the fix.

The startup schema validates each variable once. After that, `const hostname = process.env.HOST;` only gives the value a second name. A reader takes the second name for a second check, and must look up which variable it holds. `zukhruf/no-single-env-read-wrapper` already refuses a function with that job, but not a constant.

## Decision

`zukhruf/no-process-env-alias`, in the config `zukhruf/env`, reports as an error a `const` whose value is

- one read of one variable, such as `process.env.X`, `process.env['X']`, `process.env.X!` or `process.env.X as T`, however often the constant is read;
- that read in `Number(…)`, `parseInt(…)` or `Number.parseInt(…)`, when one place reads the constant and the file does not export it.

Read `process.env.X` where it is used. These constants pass:

- **One that a nested function reads.** TypeScript does not carry the narrowing of `process.env.X` into a closure, but it carries that of a `const`.
- **One of a variable that the same file writes or deletes.** It saves the old value. A computed key, `Object.assign(process.env, …)` and `process.env = …` count as a write of each variable.
- **One whose check another constant holds**, as in `const signedIn = token !== undefined`. TypeScript narrows `token` by `signedIn`, and does not narrow `process.env.TOKEN` by it.
- **One that derives a value**: `process.env.X ?? 'a'`, `new URL(process.env.X)`, `process.env.X.split(',')`, and a number that several places share.

The fix puts the read at each use and removes the constant. There is no fix, only the report, when the constant

- is exported, has a type annotation, shares its declaration, or is used in `typeof`;
- has a comment directly above it or on its lines, because the comment would lose its subject;
- is an `as T` or a `satisfies T` that several places read, because a check of `process.env.X as T` does not narrow the next one. Declare the type of the variable on `ProcessEnv` instead;
- cannot move as text: `process` means something else at the use, or two statements without semicolons would become one.

Constants whose declarations and uses interleave share one fix, on the first of them.

## Considered Options

- **More cases in `no-single-env-read-wrapper`.** [ADR 0001](./0001-one-key-per-check.md) gives each check its own key, so that a repo can turn off one of them. The two rules never report the same code: one reports a function, the other a constant.
- **Report each constant that converts a number.** Two uses would then convert twice. A conversion that several places share is a value of its own.
- **Report a constant that a closure reads, too.** The code would need `!` or a second check, which is the noise that the rule removes.

## Consequences

- A host with `zukhruf/env` gets errors at the update ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)). On 2026-12-28 a count over nine repos with that config found 24 constants in six of them, and the fix covers 16. The other 8 have a comment above them.
- `process.env.X` is read at the use, not at the declaration. A write from another file between the two is not seen by the rule.

## Confirmation

`src/environment/no-process-env-alias.test.ts` has the cases above with their fixed text, and proves that the two rules report different code.
