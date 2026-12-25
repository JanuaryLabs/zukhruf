/** An object whose every member is a method: the calls that one end can make of the other. */
export type Methods<T> = { [K in keyof T]: (...params: never[]) => unknown };

/**
 * The methods that a peer is only notified of: those that return exactly
 * `void` (rpc ADR 0009). `undefined` and `never` are assignable to `void`,
 * but they are answers.
 */
export type NotifiedMethod<Remote extends Methods<Remote>> = {
  [M in keyof Remote]: [
    Exclude<ReturnType<Remote[M]>, void> | Exclude<void, ReturnType<Remote[M]>>,
  ] extends [never]
    ? M
    : never;
}[keyof Remote] &
  string;

/** The methods that a peer answers: every one that is not only notified, so also one that returns `Promise<void>`. */
export type CalledMethod<Remote extends Methods<Remote>> = Exclude<
  keyof Remote,
  NotifiedMethod<Remote>
> &
  string;

/** The checks of the called methods alone. `Client` holds them as this type, because TypeScript does not let it call `AnswerChecks` indexed by a generic method name. */
export type CallChecks<Remote extends Methods<Remote>> = {
  [M in CalledMethod<Remote>]: (
    answer: unknown,
  ) => answer is Awaited<ReturnType<Remote[M]>>;
};

/**
 * For each called method of the peer, the check of its answer. An answer
 * arrives from another thread or process, so its shape is checked before it
 * is given its type (mutex ADR 0017). A notified method has no answer, so a
 * check for it does not compile.
 */
export type AnswerChecks<Remote extends Methods<Remote>> =
  CallChecks<Remote> & { [M in NotifiedMethod<Remote>]?: never };

/**
 * For each method that peers may call, the check of its parameters. A method
 * with no check is not served, also when the target has it.
 */
export type ParamChecks<Local extends Methods<Local>> = {
  [M in keyof Local]?: (
    params: readonly unknown[],
  ) => params is Parameters<Local[M]>;
};
