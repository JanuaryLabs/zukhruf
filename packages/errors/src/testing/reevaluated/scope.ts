// The one scope of a package, in a module of its own. A test evaluates the
// module of its errors a second time while this module is evaluated once, as
// hot module reload of an edited error file does.
import { ErrorScope } from '../../index.ts';

export const errors = new ErrorScope('@zukhruf/probe');
