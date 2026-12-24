import { SearchSpace } from '../space.ts';

/**
 * Builds a `SearchSpace` from arguments the types do not check, as JavaScript callers and
 * declarations read from data build it. The declaration checks guard these callers too.
 */
export function declareUntyped(...args: unknown[]): void {
  Reflect.construct(SearchSpace, args);
}
