import { ErrorScope } from '@zukhruf/errors';

/** The one scope of the package. No entry point exports it. */
export const errors = new ErrorScope('@zukhruf/model-middleware');
