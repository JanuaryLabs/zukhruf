import { Duplex, Writable } from 'node:stream';

// The channel of the protocol library, by the members that the stream uses,
// so that no declaration file names a type of that library.
type Channel = Duplex & { close(): void; incoming: unknown };

type Callback = (error?: Error | null) => void;

/** What the stream can still do with its channel. */
interface ChannelPhase {
  write(chunk: Buffer, callback: Callback): void;
  end(): void;
  close(): void;
}

// ssh2 1.17.0 keeps the callback of a write that waits for window
// (Channel.js:186-194) and calls it only at a window adjust
// (client.js:625-637), so on the close of the channel nothing calls it: the
// write stays in `waiting` until the destroy of the stream fails it.
function openPhase(channel: Channel, waiting: Set<Callback>): ChannelPhase {
  return {
    write(chunk, callback) {
      waiting.add(callback);
      // At CHANNEL_CLOSE, ssh2 ends the channel before it emits close
      // (onCHANNEL_CLOSE in utils.js). A write after that end fails and
      // destroys the channel, so the check comes first: the write waits for
      // the close.
      if (channel.writableEnded) return;
      channel.write(chunk, (error?: Error | null) => {
        if (waiting.delete(callback)) callback(error);
      });
    },
    end: () => {
      channel.end();
    },
    // ssh2 1.17.0 sends CHANNEL_WINDOW_ADJUST for data that comes after its
    // CHANNEL_CLOSE: windowAdjust (Channel.js:280) skips only the state
    // closed, not closing. A server on golang.org/x/crypto/ssh, such as
    // Tailscale SSH, removes the channel when the CHANNEL_CLOSE comes, so it
    // reads the adjust as one for an unknown channel and ends the connection,
    // with every channel on it ("ssh: invalid channel", mux.go
    // handleUnknownChannelPacket). A window of 0 makes ssh2 drop the late
    // data (client.js:580), and so send no adjust for it.
    close() {
      channel.close();
      const { incoming } = channel;
      if (typeof incoming === 'object' && incoming !== null) {
        Object.assign(incoming, { window: 0 });
      }
    },
  };
}

// The other side or the connection closed the channel: ssh2 sends nothing more
// on it. A write waits in `waiting` for the destroy of the stream to fail it,
// and `endWriting` brings that destroy.
function closedPhase(
  waiting: Set<Callback>,
  endWriting: () => void,
): ChannelPhase {
  return {
    write(_chunk, callback) {
      waiting.add(callback);
      endWriting();
    },
    end() {},
    close() {},
  };
}

// A channel of ssh2 as a Duplex with the semantics of node:stream. ssh2
// 1.17.0's Channel replaces destroy() with end() and close(), emits no error
// and never sets `destroyed` (Channel.js:212), and its _write drops the
// callback of a write on a closed channel (Channel.js:160), so a write would
// wait forever.
export class ChannelStream extends Duplex {
  readonly #channel: Channel;
  readonly #waiting = new Set<Callback>();
  #phase: ChannelPhase;

  /** `lost` gives the error that ended the connection, when it ended the channel. */
  constructor(channel: Channel, lost: () => Error | undefined) {
    super({ allowHalfOpen: true });
    this.#channel = channel;
    this.#phase = openPhase(channel, this.#waiting);
    channel.on('data', (chunk: Buffer) => {
      if (!this.push(chunk)) channel.pause();
    });
    // ssh2 emits the close of the connection before it ends and closes its
    // channels (client.js:813-829), so `lost` is known in both listeners.
    const destroyIfLost = (): boolean => {
      const cause = lost();
      if (cause === undefined) return false;
      this.#closePhase();
      this.destroy(new Error('ssh: the connection was lost', { cause }));
      return true;
    };
    channel.once('end', () => {
      if (!destroyIfLost()) this.push(null);
    });
    channel.once('close', () => {
      if (destroyIfLost()) return;
      this.#closePhase();
      this.push(null);
      const close = (): void => {
        this.destroy(
          this.#waiting.size === 0
            ? undefined
            : new Error('ssh: the channel is closed'),
        );
      };
      if (this.readableEnded) close();
      else {
        this.once('end', close);
        if (this.#waiting.size > 0) this.endWriting();
      }
    });
  }

  /**
   * Brings the failure of a write that a closed channel cannot take. A failure
   * destroys the stream, which drops what is left to read, so the write fails
   * as a write to a closed socket does only at the end of the data. Node emits
   * that end only to a reader. read(0) emits it too, when nothing is left to
   * read, so that a caller that only writes gets the failure.
   */
  protected endWriting(): void {
    this.read(0);
  }

  /** The channel takes no more writes: ends the one that waits, and each later one. */
  protected closeWriting(): void {
    this.#closePhase();
    if (this.#waiting.size > 0) this.endWriting();
  }

  #closePhase(): void {
    this.#phase = closedPhase(this.#waiting, () => {
      this.endWriting();
    });
  }

  override _read(): void {
    this.#channel.resume();
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: Callback,
  ): void {
    this.#phase.write(chunk, callback);
  }

  override _final(callback: Callback): void {
    this.#phase.end();
    callback();
  }

  // Node fails the writes in its buffer at a destroy, but only after _write
  // called back for the one before them (errorBuffer in Node 26.15's
  // writable.js), so the stream fails that one itself. It does so on the next
  // tick, because the callback of a write that ssh2 already sent is on this one.
  override _destroy(error: Error | null, callback: Callback): void {
    this.#phase.close();
    const fail: Callback = (cause) => {
      for (const waiting of this.#waiting) {
        this.#waiting.delete(waiting);
        waiting(cause);
      }
    };
    // Node does not export its ERR_STREAM_DESTROYED: a write to a destroyed
    // stream gives it, on the next tick.
    if (error === null) new Writable().destroy().write('', fail);
    else process.nextTick(fail, error);
    callback(error);
  }
}

/**
 * The stream of a channel that a server accepted or opened. A handler reads a
 * request and waits for the write of its answer before it reads on, so a write
 * that waited for the end of the unread data would wait for ever. It fails as
 * soon as the stream knows that the channel closed, as Go's Channel.Write does.
 */
export class ServerChannelStream extends ChannelStream {
  constructor(channel: Channel) {
    super(channel, () => undefined);
  }

  /** The client closed the channel, or the connection ended. ssh2 emits the close of the channel only once its data is read. Without a write, that data can still be read. */
  channelClosed(): void {
    this.closeWriting();
  }

  protected override endWriting(): void {
    this.destroy(new Error('ssh: the channel is closed'));
  }
}
