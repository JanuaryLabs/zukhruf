// A server and a client that leaves, in a process of their own. The server
// handles each promise that the package gives it, and the program prints what
// became of the session. An unhandled rejection, or an `error` event with no
// listener, ends the process instead.
//
//   node --unhandled-rejections=strict leaving-client.ts <way>
import assert from 'node:assert/strict';
import { type Socket, connect } from 'node:net';
import { Duplex, type Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { setImmediate as nextMacrotask } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import ssh2, { type ClientProtocol } from 'ssh2';

import { Server, TcpEndpoint } from '@zukhruf/net';

import { PrivateKey, ServerConn, type ServerSession } from '../index.ts';
import { hostKey } from './host-key.ts';

// The messages that ssh2 1.17.0 sends only in its own order
// (lib/protocol/Protocol.js).
declare module 'ssh2' {
  interface Client {
    readonly _protocol: ClientProtocol;
  }
  interface ClientProtocol {
    exec(channel: number, command: string, wantReply: boolean): void;
    channelData(channel: number, data: Buffer): void;
    channelWindowAdjust(channel: number, bytes: number): void;
    channelClose(channel: number): void;
  }
}

interface Command {
  readonly session: ServerSession;
  readonly accept: () => void;
  /** Resolves when the connection of the server ended. */
  readonly ended: () => Promise<void>;
  /** The client sends the messages in one segment. */
  readonly burst: (
    send: (protocol: ClientProtocol, channel: number) => void,
  ) => void;
}

interface Way {
  /** The stream that the server gets for the socket of the client. */
  readonly transport: (socket: Socket) => Duplex;
  /** What the client sends in the segment of its exec, after the exec. */
  readonly withExec: (protocol: ClientProtocol, channel: number) => void;
  readonly run: (command: Command, client: ssh2.Client) => Promise<object>;
}

const settled = async (promise: Promise<void>): Promise<string> => {
  const [outcome] = await Promise.allSettled([promise]);
  return outcome.status === 'rejected' ? String(outcome.reason) : 'done';
};
const write = (output: Writable, bytes: number): Promise<string> =>
  settled(
    new Promise((resolve, reject) => {
      output.write(Buffer.alloc(bytes), (error) => {
        if (error) reject(error);
        else resolve();
      });
    }),
  );
const sendTenBytes = (protocol: ClientProtocol, channel: number): void =>
  protocol.channelData(channel, Buffer.alloc(10));
const ran = async ({ session, accept }: Command): Promise<object> => {
  accept();
  const exit = await settled(session.exit(0));
  // The channel gives its data to stdin before the next turn, while nothing
  // here reads stdin or listens for an error of it.
  await nextMacrotask();
  const stdin = await buffer(session.stdin);
  return { stdin: stdin.length, exit };
};

const ways: Readonly<Record<string, Way>> = {
  'close-with-exec': {
    transport: (socket) => socket,
    withExec: (protocol, channel) => {
      protocol.channelClose(channel);
    },
    run: ran,
  },
  'data-and-close-with-exec': {
    transport: (socket) => socket,
    withExec: (protocol, channel) => {
      sendTenBytes(protocol, channel);
      protocol.channelClose(channel);
    },
    run: ran,
  },
  'connection-lost-before-accept': {
    transport: (socket) => socket,
    withExec: sendTenBytes,
    async run(command, client) {
      client.end();
      await command.ended();
      return ran(command);
    },
  },
  // The data of this stream comes in a microtask, as that of each stream over
  // a Web stream does, so the close comes before the promises that a write of
  // the same turn waits for.
  'close-before-a-write-to-stderr-goes-out': {
    transport: (socket) => Duplex.fromWeb(Duplex.toWeb(socket)),
    withExec: () => {},
    async run({ session, accept, burst }) {
      accept();
      const late = Promise.withResolvers<string>();
      const stdout = new Promise<string>((resolve) => {
        session.stdout.write(Buffer.alloc(3 * 1024 * 1024), (error) => {
          resolve(error ? String(error) : 'done');
          late.resolve(write(session.stderr, 1));
        });
      });
      burst((protocol, channel) => {
        protocol.channelWindowAdjust(channel, 4 * 1024 * 1024);
        protocol.channelClose(channel);
      });
      return {
        stdout: await stdout,
        stderr: await late.promise,
        exit: await settled(session.exit(0)),
      };
    },
  },
};

const {
  positionals: [name = ''],
} = parseArgs({ allowPositionals: true });
const way = ways[name];
assert.ok(way, `usage: leaving-client.ts <${Object.keys(ways).join(' | ')}>`);

const accepted = Promise.withResolvers<ServerConn>();
await using serving = await new Server((socket) => {
  ServerConn.handshake(way.transport(socket), {
    hostKeys: [PrivateKey.parse(Buffer.from(hostKey()))],
    password: () => {},
  }).then(accepted.resolve, accepted.reject);
}).serve(new TcpEndpoint());
const socket = connect(serving.address.port, '127.0.0.1');
const client = new ssh2.Client();
client.on('error', () => {});
client.connect({ sock: socket, username: 'test', password: 'test' });
const conn = await accepted.promise;

const sent = Promise.withResolvers<{
  protocol: ClientProtocol;
  channel: number;
}>();
const burst = (send: () => void): void => {
  socket.cork();
  send();
  socket.uncork();
};
client.once('ready', () => {
  const protocol = client._protocol;
  const exec = protocol.exec.bind(protocol);
  protocol.exec = (channel, command, wantReply) => {
    burst(() => {
      exec(channel, command, wantReply);
      way.withExec(protocol, channel);
    });
    sent.resolve({ protocol, channel });
  };
  client.exec('command', () => {});
});

const channels = conn.channels()[Symbol.asyncIterator]();
const first = await channels.next();
if (first.done || first.value.type !== 'session') {
  throw new Error('the client opened no session');
}
const session = first.value.accept();
const { protocol, channel } = await sent.promise;
for await (const request of session.requests()) {
  if (request.type !== 'exec') throw new Error(`got ${request.type}`);
  const outcome = await way.run(
    {
      session,
      accept: () => {
        request.accept();
      },
      async ended() {
        const next = await channels.next();
        assert.ok(next.done, 'the client opened another channel');
      },
      burst: (send) => burst(() => send(protocol, channel)),
    },
    client,
  );
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
}
client.destroy();
