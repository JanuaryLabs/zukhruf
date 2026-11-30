/** The answer guard of a method that answers nothing. */
export const isVoid = (answer: unknown): answer is void => answer === undefined;
