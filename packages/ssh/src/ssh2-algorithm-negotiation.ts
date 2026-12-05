/**
 * Every use of the internals of ssh2 1.17.0 for a key exchange that finds no
 * common algorithm. ssh2 is pinned exactly; re-check each line below on a
 * version bump.
 *
 * Why: ssh2 reports a list with no common algorithm only with a text of its
 * own, such as 'Handshake failed: no matching host key format', and gives
 * neither list. Go's text names both lists (x/crypto/ssh common.go
 * findCommon, AlgorithmNegotiationError). ssh2 keeps the server's KEXINIT in
 * local variables of handleKexInit only.
 *
 * - lib/protocol/Protocol.js:234: `_offer` is the KexInit of the client; its
 *   `lists.<kind>.array` are the names of the KEXINIT that it sends
 *   (lib/protocol/kex.js:1647-1700) and that handleKexInit matches against
 *   (kex.js:197). A Cisco-1.25 server (BAD_DHGEX, kex.js:200-213) is matched
 *   against the key exchange list without its group-exchange names.
 * - lib/protocol/Protocol.js:239: `_packetRW.read` is a PacketReader whose
 *   read() returns each payload of the key exchange as it is
 *   (lib/protocol/zlib.js:242-248), before kex.js:1782-1812 hands the first
 *   KEXINIT to handleKexInit. The key exchange replaces the reader only at
 *   its end (kex.js:980).
 * - lib/protocol/kex.js:263-487: each list with no common name ends the
 *   handshake through doFatalError with one fixed text per list, which calls
 *   `_onError` (Protocol.js:123) last (lib/protocol/utils.js:171-191).
 */
import type ssh2 from 'ssh2';

declare module 'ssh2' {
  interface Client {
    readonly _protocol: ClientProtocol;
  }
  interface ClientProtocol {
    readonly _offer: { readonly lists: OfferedLists };
    readonly _packetRW: { readonly read: { read(payload: Buffer): Buffer } };
    _onError: (error: Error) => void;
  }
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

/** A list with no name in common: the name Go gives it, the client's names and the server's. */
export interface AlgorithmMismatch {
  readonly what: string;
  readonly client: readonly string[];
  readonly server: readonly string[];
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

/** Calls `mismatched` with the list of the server's first KEXINIT that has no name in common with the client's, before ssh2's own handler of the error, so that it comes before the 'error' of the client. The protocol exists from `connect()` on. */
export function onAlgorithmMismatch(
  connection: ssh2.Client,
  mismatched: (mismatch: AlgorithmMismatch) => void,
): void {
  const protocol = connection._protocol;
  const reader = protocol._packetRW.read;
  const ssh2Read = reader.read.bind(reader);
  let server: readonly (readonly string[])[] | undefined;
  reader.read = (payload) => {
    const read = ssh2Read(payload);
    if (read[0] === KEXINIT) server = nameLists(read);
    return read;
  };
  const lists = protocol._offer.lists;
  const client = [
    lists.kex,
    lists.serverHostKey,
    lists.cs.cipher,
    lists.sc.cipher,
    lists.cs.mac,
    lists.sc.mac,
    lists.cs.compress,
    lists.sc.compress,
  ];
  const ssh2OnError = protocol._onError;
  protocol._onError = (error) => {
    const mismatch = mismatches.get(error.message);
    if (mismatch) {
      const ours = client[mismatch.index];
      const offered = server?.[mismatch.index];
      if (ours && offered) {
        mismatched({
          what: mismatch.what,
          client: ours.array,
          server: offered,
        });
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
