import {
  type CommonSections,
  type NoFailedState,
  RenderedUnitFile,
  type UnitFile,
} from './unit-file.ts';
import type { TargetName } from './unit-files.ts';
import type { ManagerKind } from './values.ts';

/** A target, from its keys. It has no section of its own. Pure: the same keys give the same `text`, whatever their order. */
export class TargetFile<M extends ManagerKind>
  extends RenderedUnitFile<'target', M>
  implements UnitFile<M>
{
  constructor(
    definition: CommonSections<M> & NoFailedState & { name: TargetName },
  ) {
    super('target', definition);
  }
}
