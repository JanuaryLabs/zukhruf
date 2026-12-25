import { type AbsolutePath, namedPathUnitName } from './names.ts';
import {
  type NeverFails,
  RenderedUnitFile,
  type UnitFile,
  type UntemplatedSections,
} from './unit-file.ts';
import type { ManagerKind } from './values.ts';

/** Settings of a device that the kernel makes: systemd.device(5). Pure: the same keys give the same `text`, whatever their order. The class makes the name from `device`. A unit in `Wants=` starts when the device appears. For a device that is there already, a reload does not start it. */
export class DeviceFile<M extends ManagerKind>
  extends RenderedUnitFile<'device', M>
  implements UnitFile<M>
{
  constructor({
    device,
    ...definition
  }: UntemplatedSections<M> & NeverFails & { device: AbsolutePath }) {
    super('device', {
      ...definition,
      name: namedPathUnitName(device, 'device', 'device'),
    });
  }
}
