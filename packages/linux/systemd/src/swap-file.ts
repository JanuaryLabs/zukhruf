import type * as Keys from './directives.generated.ts';
import { type AbsolutePath, namedPathUnitName } from './names.ts';
import {
  type NonServiceProcessKeys,
  RenderedUnitFile,
  type UnitFile,
  type UntemplatedSections,
} from './unit-file.ts';

/** A swap device or a swap file, from its keys. Pure: the same keys give the same `text`, whatever their order. The class makes the name from `What`. systemd.swap(5): only for the system manager, and the user manager of root. */
export class SwapFile
  extends RenderedUnitFile<'swap', 'system'>
  implements UnitFile<'system'>
{
  constructor(definition: SwapDefinition) {
    super('swap', {
      ...definition,
      name: namedPathUnitName(definition.Swap.What, 'swap', 'What of [Swap]'),
      manager: 'system',
    });
  }
}
export type SwapDefinition = Omit<UntemplatedSections<'system'>, 'manager'> & {
  Swap: Omit<Keys.SwapKeys, 'What'> &
    NonServiceProcessKeys<'system'> & { What: AbsolutePath };
};
