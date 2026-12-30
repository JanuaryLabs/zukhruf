# A refusal is a family with a leaf for each next step, and a host throws its own

Status: Accepted 2026-12-30 (backlog #12062).

Decision-makers: Ezz, on 2026-12-30, on the split into one class for each situation, by his principle: "An error class names one situation with one next step, and writes its own sentence." The zukhruf session of that day chose the leaves.

`RefusedDataError` took any sentence. It stood for a bad value, for text that is not JSON and for a file of an older version of evals, so code that caught it had to read the text to know the next step. Hosts threw it for data of their own, with their own words, so it did not say either that evals refused the data.

## Decision

1. **`RefusedDataError` is an abstract branded family** ([errors ADR 0005](../../../errors/docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)) with a closed union of ten names. `instanceof RefusedDataError` still catches each refusal of evals.
2. **There is one leaf for each next step, not one for each throw.** 18 of the 39 throws are a value that is not of the form that its place takes, and are one class, `RefusedValueError`. A file of an older version is an `OutdatedFileError`, since the next step is a new comparison or decision and not a repair of the file. The [README](../../README.md#errors) lists the leaves.
3. **A result file that contradicts itself is a `ContradictoryResultError`.** A verdicts or decision file is computed, so a person who writes the expected value there forges the result. The next step is to take the file as the run gave it. The leaf holds each value of the right form that does not agree with another value of the file or with the method: coverage of other runs, means that do not give the difference, a result that the gate does not allow, a bound, a level or a status that the rule does not give. A value of the wrong form, such as a text for a mean, stays a `RefusedValueError`, and so does a rule that is wrong by itself, such as one that names a measure twice.
4. **A constructor takes facts**: the place, the name of the value, what is expected and what is given ([errors ADR 0008](../../../errors/docs/adr/0008-a-branded-class-has-a-constructor-that-takes-the-facts-and-writes-the-message.md)). The sentences stay as they were, but for how a value is shown: a refused `NaN` or `Infinity` is shown by its name in every message, where some showed `null`, and a value that has no JSON is shown on one line. A leaf takes no phrase that it can write itself: `RepeatedEntryError`, `FieldCountError` and `OutdatedFileError` take a kind, and `MissingRunNameError` takes nothing. `RefusedValueError` takes `what` and `expected` as phrases, since each place has its own. `ContradictoryResultError` takes `expected` as a phrase too, or the comparison with its compared and its covered runs. The reader that has the numbers checks them.
5. **A host does not throw the family.** Its own rules have next steps that evals does not know, and the union of names is closed. A host has an error class of its own. `Row.fieldError` stays for a field that a host reads from a `Row`: evals writes the sentence from the facts, and gives a `RefusedValueError`.

## Considered Options

- **An open family, whose names a host adds.** `instanceof` would then not say who refused the data, and a caller could not go through the leaves.
- **One class with a `kind`.** The constructor would hold fields that only some kinds have.
- **One leaf for each throw.** Most of them share a next step, so a caller would list many classes for one answer.
- **One closed family by next step.** This option was selected.

## Consequences

- This breaks a host that calls `new RefusedDataError(…)`: it does not compile. It throws an error of its own.
- `error.name` is the name of the leaf. A host that compares it with `'RefusedDataError'` uses `instanceof`.
- A new situation is a new leaf and a new name in the union.

## Confirmation

[refused-data.test.ts](../../src/ranking/refused-data.test.ts) causes one refusal of each leaf through a reader, and checks its class, the family and that `report` calls it operational.
