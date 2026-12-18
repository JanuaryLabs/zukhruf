// The one scope of a package, in a module of its own, which two of its
// modules import.
import { ErrorScope } from '../../index.ts';

export const errors = new ErrorScope('@zukhruf/probe');
