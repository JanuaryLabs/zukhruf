/** @zukhruf/ssh/control: one connection for many processes, as OpenSSH's ControlMaster. */
export { ControlClient } from './control/control-client.ts';
export { type ChannelOpener, ControlMaster } from './control/control-master.ts';
export type * from './session-types.ts';
