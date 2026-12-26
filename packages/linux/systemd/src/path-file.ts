import type * as Keys from './directives.generated.ts';
import type { UnitName, UnitType } from './names.ts';
import type { PathName } from './path.ts';
import {
  type AtLeastOne,
  type CommonSections,
  RenderedUnitFile,
  type UnitFile,
} from './unit-file.ts';
import type { ManagerKind, Specified } from './values.ts';

/** A path unit, from its keys. Pure: the same keys give the same `text`, whatever their order. */
export class PathFile<M extends ManagerKind>
  extends RenderedUnitFile<'path', M>
  implements UnitFile<M>
{
  constructor(definition: PathDefinition<M>) {
    super('path', definition);
  }
}
export type PathDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: PathName;
  Path: PathSection;
};
/**
 * With no path to watch the manager refuses the unit, so one is required.
 *
 * `MakeDirectory: true` makes each path of `PathChanged`, `PathModified` and `DirectoryNotEmpty`, so it needs one of them. systemd.path(5): "This option is ignored for `PathExists=` settings." The source of systemd ignores it for `PathExistsGlob` too. `DirectoryMode` needs `MakeDirectory: true`: "If `MakeDirectory=` is enabled, use the mode specified here to create the directories in question."
 */
export type PathSection = Omit<Keys.PathKeys, Watch | 'Unit'> &
  AtLeastOne<Pick<Keys.PathKeys, Watch>> & {
    /**
     * With no Unit, the path starts the service of its own name. systemd.path(5): "The argument is a unit name, whose suffix is not `.path`." systemd takes the `.path` of another unit without a word.
     *
     * systemd ignores a text that does not end in a unit type, and `%n`, says so, and starts the service of the path's own name: `SystemdAnalyze.verify()` gives its words. It takes `` specified`job@%i` `` for the instance `a.service`, and ignores it for `a`.
     */
    Unit?: UnitName<Exclude<UnitType, 'path'>> | Specified;
  } & (
    | { MakeDirectory?: false }
    | AtLeastOne<Pick<Keys.PathKeys, Exclude<Watch, Existing>>>
  ) &
  ({ DirectoryMode?: never } | { MakeDirectory: true });
type Existing = 'PathExists' | 'PathExistsGlob';
export type Watch =
  Existing | 'PathChanged' | 'PathModified' | 'DirectoryNotEmpty';
