import type * as Keys from './directives.generated.ts';
import type { SocketName } from './socket.ts';
import {
  type AllOrNone,
  type CommonSections,
  type NonServiceProcessKeys,
  RenderedUnitFile,
  type UnitFile,
} from './unit-file.ts';
import type { Lines, ManagerKind, Size } from './values.ts';

/** A socket, from its keys. Pure: the same keys give the same `text`, whatever their order. The order of `Listen` stays: the service gets the sockets in it. */
export class SocketFile<M extends ManagerKind>
  extends RenderedUnitFile<'socket', M>
  implements UnitFile<M>
{
  constructor(definition: SocketDefinition<M>) {
    super('socket', definition);
  }
}
export type SocketDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: SocketName;
  Socket: SocketSection<M>;
};
/**
 * With no address the manager refuses the unit, so `Listen` is required.
 *
 * `Symlinks` lead to the one path of `Listen` that is a socket or a FIFO. When there is none, or more than one, systemd refuses the unit: "Unit has symlinks set but none or more than one node in the file system. Refusing."
 */
export type SocketSection<M extends ManagerKind> = Omit<
  Keys.SocketKeys,
  | 'Listen'
  | 'Accept'
  | 'Service'
  | 'FlushPending'
  | 'Writable'
  | 'MaxConnections'
  | 'MaxConnectionsPerSource'
  | 'MessageQueueMaxMessages'
  | 'MessageQueueMessageSize'
  | 'DeferTrigger'
  | 'DeferTriggerMaxSec'
> &
  NonServiceProcessKeys<M> &
  (OneService | ServiceForEach);
/** One service for all connections. */
type OneService = Required<Pick<Keys.SocketKeys, 'Listen'>> &
  Pick<
    Keys.SocketKeys,
    'Service' | 'FlushPending' | 'DeferTrigger' | 'DeferTriggerMaxSec'
  > & {
    Accept?: false;
    /** systemd.socket(5): "May only be used in conjunction with `ListenSpecial=`." systemd ignores `true` without one, and that is a RangeError. */
    Writable?: boolean;
    MaxConnections?: never;
    MaxConnectionsPerSource?: never;
    /** systemd.socket(5): it is set "on the connection sockets accepted off the listening socket (and is thus only relevant in combination with `Accept=yes`)". */
    XAttrAccept?: never;
  } & DeferTriggerRule &
  MessageQueueSize;
/** systemd.socket(5) on `DeferTriggerMaxSec=`: "Configures the maximum time to defer the triggering when `DeferTrigger=` is enabled." The member with `DeferTrigger` is first, because TypeScript explains an error of a socket by the last member: half of the pair of `MessageQueueSize` would be a missing `DeferTrigger`. */
type DeferTriggerRule =
  | { DeferTrigger: Exclude<Keys.SocketDeferTrigger, false> }
  | { DeferTriggerMaxSec?: never };
/** One instance of the template `<name>@.service` for each connection. Only these two kinds of address have connections. */
type ServiceForEach = Pick<Keys.SocketKeys, 'MaxConnectionsPerSource'> & {
  Listen: Lines<
    Pick<Keys.ListenLines, 'ListenStream' | 'ListenSequentialPacket'>
  >;
  Accept: true;
  /** A whole number. systemd ignores another one and says so, and it refuses the unit for 0: "MaxConnection= setting too small. Refusing." */
  MaxConnections?: number;
  Service?: never;
  /** `udplite` is for a `ListenDatagram`, which has no connections. */
  SocketProtocol?: Exclude<Keys.SocketKeys['SocketProtocol'], 'udplite'>;
  /** For a `ListenFIFO`, which has no connections. */
  PipeSize?: never;
  /** systemd.socket(5): "May only be used when `Accept=no`." */
  FlushPending?: never;
  Writable?: never;
  DeferTrigger?: never;
  DeferTriggerMaxSec?: never;
  MessageQueueMaxMessages?: never;
  MessageQueueMessageSize?: never;
};
/** systemd.socket(5): "Note that either none or both of these variables need to be set." systemd uses neither when one is not there: `mq_address_create()` in socket.c, read, not run. Both are for the queues of `ListenMessageQueue`, and without one they are a RangeError. */
type MessageQueueSize = AllOrNone<{
  MessageQueueMaxMessages: number;
  MessageQueueMessageSize: Size;
}>;
