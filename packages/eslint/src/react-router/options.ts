import type { TypeOrValueSpecifier } from '../base/options.ts';

// A loader or an action throws `redirect()`, `replace()` (a Response) or
// `data()` (a DataWithResponseInit) to stop and answer at once. React Router
// catches the thrown value and renders it, so it is not an error that loses
// its stack.
const ROUTER_THROWS: TypeOrValueSpecifier[] = [
  { from: 'lib', name: 'Response' },
  { from: 'package', package: 'react-router', name: 'DataWithResponseInit' },
];

/** Options for `@typescript-eslint/only-throw-error` in react-router files: React Router's thrown types. */
export function reactRouterOnlyThrowError() {
  return { allow: [...ROUTER_THROWS] };
}
