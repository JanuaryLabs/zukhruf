import { ErrorScope } from '@zukhruf/errors';

// The errors of this package (@zukhruf/errors ADR 0002). Each class brands
// itself with it.
export const errors = new ErrorScope('@zukhruf/batch');
