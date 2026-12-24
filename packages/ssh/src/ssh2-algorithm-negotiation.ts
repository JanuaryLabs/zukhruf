/**
 * Every use of the internals of ssh2 1.17.0 for a key exchange that finds no
 * common algorithm, on the client and on the server, first or rekey. ssh2 is
 * pinned exactly; re-check each line below on a version bump.
 *
 * Why: ssh2 reports a list with no common algorithm only with a text of its
 * own, such as 'Handshake failed: no matching host key format', and gives
 * neither list. Go's text names both lists (x/crypto/ssh common.go
 * findCommon, AlgorithmNegotiationError), for every key exchange of the
 * connection (handshake.go). ssh2 keeps the peer's KEXINIT in local variables
 * of handleKexInit only.
 *
 * - lib/client.js:299, lib/server.js:478: `_protocol` is the Protocol of a
 *   client and of a server connection, made before the version exchange.
 * - lib/protocol/Protocol.js:234: `_offer` is this side's KexInit; its
 *   `lists.<kind>.array` are the names of the KEXINIT that it sends
 *   (lib/protocol/kex.js:110-111, :1647-1700) and that handleKexInit matches
 *   against (kex.js:197). A Cisco-1.25 server (BAD_DHGEX, kex.js:200-213) is
 *   matched against the key exchange list without its group-exchange names.
 * - lib/protocol/Protocol.js:238-241: `_packetRW.read` is a PacketReader
 *   whose read() returns each payload as it is (lib/protocol/zlib.js:242-248),
 *   or a ZlibPacketReader. The first KEXINIT passes it in onKEXPayload
 *   (kex.js:1782, handed to handleKexInit at :1802-1812), a KEXINIT of a
 *   rekey in onPayload (Protocol.js:2041, handled by kex.js:1906). ssh2
 *   assigns a new reader at the end of each key exchange (kex.js:980) and at
 *   a zlib@openssh.com user authentication (Protocol.js:1815, :2051), so the
 *   property is watched, not one reader.
 * - lib/protocol/kex.js:263-487: each list with no common name ends the key
 *   exchange through doFatalError with one fixed text per list, which calls
 *   `_onError` (Protocol.js:123) last (lib/protocol/utils.js:171-191).
 */
import type ssh2 from 'ssh2';

import { AlgorithmNegotiationError } from './algorithm-negotiation.ts';

interface PacketReader {
  read(payload: Buffer): Buffer;
}

interface NegotiatingProtocol {
  readonly _offer: { readonly lists: OfferedLists };
  readonly _packetRW: { read: PacketReader };
  _onError: (error: Error) => void;
}

interface OfferedList {
  readonly array: readonly string[];
}

interface OfferedLists {
  readonly kex: OfferedList;
  readonly serverHostKey: OfferedList;
  readonly cs: Direction;
  readonly sc: Direction;
}

interface Direction {
  readonly cipher: OfferedList;
  readonly mac: OfferedList;
  readonly compress: OfferedList;
}

const KEXINIT = 20;

/** For each text of ssh2, the index of its list in a KEXINIT (RFC 4253 §7.1) and the name that Go's findAgreedAlgorithms gives it. */
const mismatches = new Map<string, { index: number; what: string }>([
  [
    'Handshake failed: no matching key exchange algorithm',
    { index: 0, what: 'key exchange' },
  ],
  [
    'Handshake failed: no matching host key format',
    { index: 1, what: 'host key' },
  ],
  [
    'Handshake failed: no matching C->S cipher',
    { index: 2, what: 'client to server cipher' },
  ],
  [
    'Handshake failed: no matching S->C cipher',
    { index: 3, what: 'server to client cipher' },
  ],
  [
    'Handshake failed: no matching C->S MAC',
    { index: 4, what: 'client to server MAC' },
  ],
  [
    'Handshake failed: no matching S->C MAC',
    { index: 5, what: 'server to client MAC' },
  ],
  [
    'Handshake failed: no matching C->S compression',
    { index: 6, what: 'client to server compression' },
  ],
  [
    'Handshake failed: no matching S->C compression',
    { index: 7, what: 'server to client compression' },
  ],
]);

function isNegotiatingProtocol(value: unknown): value is NegotiatingProtocol {
  return (
    value instanceof Object &&
    '_offer' in value &&
    value._offer instanceof Object &&
    '_packetRW' in value &&
    value._packetRW instanceof Object &&
    'read' in value._packetRW &&
    '_onError' in value &&
    typeof value._onError === 'function'
  );
}

/** Calls `mismatched` with Go's AlgorithmNegotiationError when a KEXINIT of the peer, the first or one of a rekey, has a list with no name in common with this side's, before ssh2's own handler of the error, so that it comes before the 'error' of the connection. This side's names are the supported ones, as Go's findCommon gives them. The protocol exists from `connect()` on, and for a server connection from its 'connection' event. */
export function onAlgorithmMismatch(
  connection: ssh2.Client | ssh2.Connection,
  mismatched: (error: AlgorithmNegotiationError) => void,
): void {
  // Each file types the `_protocol` of ssh2 with the members that it uses.
  const protocol: unknown = Reflect.get<object, '_protocol'>(
    connection,
    '_protocol',
  );
  if (!isNegotiatingProtocol(protocol)) {
    throw new Error(
      'ssh: the ssh2 connection has no protocol with a key exchange',
    );
  }
  let peer: readonly (readonly string[])[] | undefined;
  const watch = (reader: PacketReader): PacketReader => {
    const ssh2Read = reader.read.bind(reader);
    reader.read = (payload) => {
      const read = ssh2Read(payload);
      if (read[0] === KEXINIT) peer = nameLists(read);
      return read;
    };
    return reader;
  };
  const packets = protocol._packetRW;
  let reader = watch(packets.read);
  Object.defineProperty(packets, 'read', {
    get: () => reader,
    set: (next: PacketReader) => {
      reader = watch(next);
    },
  });
  const ssh2OnError = protocol._onError;
  protocol._onError = (error) => {
    const mismatch = mismatches.get(error.message);
    if (mismatch) {
      const lists = protocol._offer.lists;
      const ours = [
        lists.kex,
        lists.serverHostKey,
        lists.cs.cipher,
        lists.sc.cipher,
        lists.cs.mac,
        lists.sc.mac,
        lists.cs.compress,
        lists.sc.compress,
      ][mismatch.index];
      const offered = peer?.[mismatch.index];
      if (ours && offered) {
        mismatched(
          new AlgorithmNegotiationError(mismatch.what, ours.array, offered),
        );
      }
    }
    ssh2OnError(error);
  };
}

/** The eight name-lists that a KEXINIT payload negotiates, after its message number and cookie, or undefined for a payload too short for them, which ssh2 refuses as malformed (kex.js:173-191). A list is split on commas as ssh2's readList (lib/protocol/utils.js:100-105). */
function nameLists(
  payload: Buffer,
): readonly (readonly string[])[] | undefined {
  const lists: string[][] = [];
  let offset = 1 + 16;
  for (let index = 0; index < 8; index++) {
    if (payload.length < offset + 4) return undefined;
    const size = payload.readUInt32BE(offset);
    const end = offset + 4 + size;
    if (payload.length < end) return undefined;
    const names = payload.toString('utf8', offset + 4, end);
    lists.push(names === '' ? [] : names.split(','));
    offset = end;
  }
  return lists;
}
