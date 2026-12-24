// The Error that the promise rejects with. A test over many refused cases
// compares all the errors in one assertion.
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  let value: unknown;
  try {
    value = await promise;
  } catch (error) {
    if (Error.isError(error)) return error;
    throw error;
  }
  throw new Error(`Expected a rejection, got ${JSON.stringify(value)}`);
}
