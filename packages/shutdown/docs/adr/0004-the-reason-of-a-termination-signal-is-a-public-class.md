# The reason of a termination signal is a public class

Status: Accepted 2026-12-28 (backlog #11692).

Decision-makers: Ezz, on 2026-12-28, in the kickoff dialog of backlog #11692. He picked the scope "All five (Recommended)", whose text names "the shutdown export". The zukhruf session of #11692 chose the form of the export, a class and not a getter, from the options below.

A program must tell a crash from a termination signal after the signal aborts. For example, it logs a crash as an error, and a SIGTERM from Docker is not an error.

The package gave the two causes different reasons, but the class of the reason for a termination signal, `TerminationSignalReceived`, was private. A caller saw a `DOMException` with the name `AbortError`, and only the text of its message named the termination signal.

The name `AbortError` does not tell the two causes apart. Work that a program cancels rejects with an `AbortError`. When no code handles that rejection, it is a crash ([ADR 0003](./0003-a-crash-starts-a-shutdown.md)), and its reason has the same name as the reason of a termination signal. deepagents backlog #6331 is a real case.

`close-with-grace` gives its handler the two causes in two fields: `{ signal, err }`.

## Decision

The package exports the class `TerminationSignalReceived` and the type of its field, `TerminationSignal`. `shutdown.signal.reason instanceof TerminationSignalReceived` means that a termination signal is the cause, and `reason.terminationSignal` names it. Any other reason of a stop request is the error of a crash.

## Considered Options

- **Compare the text of the message.** The text then becomes a part of the API that no type shows, and a change to it breaks the caller with no compile error.
- **A `cause` getter on `Shutdown` that returns a union.** The reason of the signal already gives the cause. The getter is a second source of the same fact, and code that gets only the `AbortSignal` cannot read it.
- **Export the class of the reason.** This option was selected. `AbortSignal.reason` is already the documented channel of the cause, and an `instanceof` check adds no second source.

## Consequences

- The behaviour of `Shutdown` does not change. The reason still has the name `AbortError` and the same message.
- The names of the class, its field and the type are now a part of the public API.
- The end of the scope with no stop request also aborts the signal, with a `DOMException` that is not a `TerminationSignalReceived`. It is not a crash. Thus a program checks the reason before the scope ends.
- An `instanceof` check compares with the class of one copy of the package. The program must import `TerminationSignalReceived` from the same installed copy as its `Shutdown`.

## Confirmation

`src/shutdown.test.ts` runs real programs that import the class from `@zukhruf/shutdown`. After SIGINT, SIGTERM and SIGHUP, the reason is a `TerminationSignalReceived` that names the termination signal. After an uncaught exception, and after an unhandled rejection with an `AbortError`, it is not.
