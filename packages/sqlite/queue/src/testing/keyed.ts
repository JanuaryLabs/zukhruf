import type { SendOptions } from 'pg-boss';

// { ...options, singletonKey }: pg-boss reads an undefined key as no key,
// which its types cannot hold under exactOptionalPropertyTypes.
export const keyed = (
  options: SendOptions,
  singletonKey: string | undefined,
) => {
  Reflect.set(options, 'singletonKey', singletonKey);
  return options;
};
