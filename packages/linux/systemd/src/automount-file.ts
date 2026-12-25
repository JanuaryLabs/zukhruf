import type * as Keys from './directives.generated.ts';
import { type AbsolutePath, namedPathUnitName } from './names.ts';
import {
  RenderedUnitFile,
  type UnitFile,
  type UntemplatedSections,
} from './unit-file.ts';
import type { TimeSpan } from './values.ts';

/** An automount, from its keys. Pure: the same keys give the same `text`, whatever their order. The class makes the name from `Where`. systemd.automount(5): only for the system manager, and the user manager of root. */
export class AutomountFile
  extends RenderedUnitFile<'automount', 'system'>
  implements UnitFile<'system'>
{
  constructor(definition: AutomountDefinition) {
    super('automount', {
      ...definition,
      name: namedPathUnitName(
        definition.Automount.Where,
        'automount',
        'Where of [Automount]',
      ),
      manager: 'system',
    });
  }
}
export type AutomountDefinition = Omit<
  UntemplatedSections<'system'>,
  'manager'
> & {
  Automount: Omit<Keys.AutomountKeys, 'Where'> & {
    Where: AbsolutePath;
    /** The kernel counts whole seconds, so systemd rounds up: `autofs_set_timeout()` in automount.c of systemd, read, not run. */
    TimeoutIdleSec?: TimeSpan;
  };
};
