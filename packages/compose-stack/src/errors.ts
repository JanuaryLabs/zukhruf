import { ErrorScope } from '@zukhruf/errors';

/** The one scope of the package. `index.ts` does not export it. */
export const errors = new ErrorScope('@zukhruf/compose-stack');
