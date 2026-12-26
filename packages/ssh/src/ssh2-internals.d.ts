/*
 * @types/ssh2 has no types for the files below lib/ of ssh2. These are the four that
 * ssh2-server-channel.ts imports. Each is `unknown`, so the importer checks at load
 * what it reads.
 */
declare module 'ssh2/lib/Channel.js' {
  const channelModule: unknown;
  export default channelModule;
}

declare module 'ssh2/lib/protocol/constants.js' {
  const constants: unknown;
  export default constants;
}

declare module 'ssh2/lib/protocol/handlers.js' {
  const messageHandlers: unknown;
  export default messageHandlers;
}

declare module 'ssh2/lib/protocol/utils.js' {
  const utilities: unknown;
  export default utilities;
}
