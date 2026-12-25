import type * as Keys from './directives.generated.ts';
import { type AbsolutePath, namedPathUnitName } from './names.ts';
import {
  type NonServiceProcessKeys,
  RenderedUnitFile,
  type UnitFile,
  type UntemplatedSections,
} from './unit-file.ts';
import type { ManagerKind, Text } from './values.ts';

/** A mount, from its keys. Pure: the same keys give the same `text`, whatever their order. systemd takes no other name than the one of `Where`, so the class makes it. The user manager of a normal user loads the file, and mount(8) then fails: a tmpfs gave `Result=exit-code`. */
export class MountFile<M extends ManagerKind>
  extends RenderedUnitFile<'mount', M>
  implements UnitFile<M>
{
  constructor(definition: MountDefinition<M>) {
    super('mount', {
      ...definition,
      name: namedPathUnitName(
        definition.Mount.Where,
        'mount',
        'Where of [Mount]',
      ),
    });
  }
}
export type MountDefinition<M extends ManagerKind> = UntemplatedSections<M> & {
  Mount: Omit<Keys.MountKeys, 'What' | 'Where'> &
    NonServiceProcessKeys<M> & {
      What: Text;
      Where: AbsolutePath;
    };
};
