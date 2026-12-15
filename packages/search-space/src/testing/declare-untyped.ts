import { SearchSpace } from '../space.ts';

/**
 * A `SearchSpace` built from arguments the types do not check, as JavaScript callers and
 * declarations read from data build it. The declaration checks guard these callers too.
 */
export const declareUntyped =
  (...args: unknown[]) =>
  () => {
    Reflect.construct(SearchSpace, args);
  };
