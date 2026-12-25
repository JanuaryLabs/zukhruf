import type * as Keys from './directives.generated.ts';
import type { SliceName } from './slice.ts';
import {
  type NeverFails,
  RenderedUnitFile,
  type ResourceKeys,
  type UnitFile,
  type UntemplatedSections,
} from './unit-file.ts';
import type { ManagerKind } from './values.ts';

/**
 * A slice, from its keys. The name says where it is: `a-b.slice` is in `a.slice`. Pure: the same keys give the same `text`, whatever their order.
 *
 * systemd refuses a name with an empty part, such as `a--b.slice`, and one with a `@`: "Invalid argument".
 */
export class SliceFile<M extends ManagerKind>
  extends RenderedUnitFile<'slice', M>
  implements UnitFile<M>
{
  constructor(
    definition: UntemplatedSections<M> &
      NeverFails & {
        name: SliceName;
        Slice?: Keys.SliceKeys &
          Keys.ManagedOOMKeys &
          Omit<ResourceKeys<M>, 'Slice'>;
      },
  ) {
    super('slice', definition);
  }
}
