/** The lines of server.ts that record a crash, above createTerminus, as node-app wrote them until 0.8.858. */
export const crashRecord = `// A crash ends the process through the drain of SIGTERM. useExit0 makes
// terminus exit 0 after the drain, which a supervisor reads as a clean stop,
// so onShutdown throws the crash and terminus exits 1. useExit0 stays: the
// image runs node as PID 1, which ignores a SIGTERM that terminus re-raises.
const crashed = new AbortController();
`;

/** The terminus option that turns a recorded crash into exit 1. */
export const onShutdownOption = `async onShutdown() {
    crashed.signal.throwIfAborted();
  },
`;
