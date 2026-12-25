// The types that the declarations of a session use: the config and the control
// entry export them, so a host that imports one entry can name them.
export type {
  Session,
  SignalName,
  signalNames,
  TerminalModes,
  WindowSize,
} from './session.ts';
