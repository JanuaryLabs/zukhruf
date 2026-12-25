/** A `TypeError` with the code that Node gives for an argument whose value it refuses. Node exports no class for it. */
export function invalidArgument(message: string): TypeError {
  return Object.assign(new TypeError(message), {
    code: 'ERR_INVALID_ARG_VALUE',
  });
}
