import { ExitError } from '@zukhruf/process';

import { gitIn } from './git.ts';
import { type RefLine, absent, readRefLines } from './ref-update.ts';
import { trackingRef } from './tracking-ref.ts';

// One ref update of the push, and what its two refs name after the steps.
export interface PushedRef extends RefLine {
  // The object that the local ref names now, or undefined when it is gone.
  readonly localNow: string | undefined;
  // Whether the local ref names another object than git gave the hook. For a
  // remote helper, such as the one of https, git reads the ref again after the
  // hook, so the push would send what it names now (ADR 0002).
  readonly movedHere: boolean;
  // The object that the remote-tracking ref of the remote branch names now, or
  // undefined when there is none, as for a tag or a push to a URL.
  readonly trackingNow: string | undefined;
  // Whether the remote-tracking ref changed while the hook ran, to another
  // object than git gave the hook. A push of this checkout or a fetch writes
  // it. A ref that was only behind the remote when the push began, and that a
  // fetch then updated, did not move.
  readonly movedThere: boolean;
}

// The refs of one push, read with git in `root`. A name is bytes to git, in
// any encoding: Latin-1 keeps each byte.
export class PushedRefs {
  readonly #root: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #remote: { readonly name: string; readonly url: string };
  readonly #lines: readonly {
    readonly line: RefLine;
    readonly tracking: string | undefined;
  }[];

  constructor({
    root,
    environment,
    remote,
    input,
  }: {
    readonly root: string;
    readonly environment: NodeJS.ProcessEnv;
    // The name and the URL of the remote: the arguments of the hook.
    readonly remote: { readonly name: string; readonly url: string };
    readonly input: Buffer;
  }) {
    this.#root = root;
    this.#environment = environment;
    this.#remote = remote;
    const name = Buffer.from(remote.name).toString('latin1');
    this.#lines = readRefLines(input.toString('latin1')).map((line) => ({
      line,
      tracking: line.remoteRef.startsWith('refs/heads/')
        ? trackingRef(name, line.remoteRef)
        : undefined,
    }));
  }

  // The object that each remote-tracking ref of the push names, or undefined
  // when the remote fetches from another URL than the push goes to: the refs then
  // say nothing about the remote of the push.
  async tracked(): Promise<ReadonlyMap<string, string> | undefined> {
    const { name, url } = this.#remote;
    try {
      const git = gitIn(this.#root, this.#environment);
      if ((await git('remote', 'get-url', name)) !== `${url}\n`)
        return undefined;
    } catch (error) {
      // A push to a URL has no remote of that name.
      if (error instanceof ExitError) return undefined;
      throw error;
    }
    return this.#objects(this.#trackingRefs());
  }

  // Each ref update as it is now. `before` is what `tracked` gave before the
  // steps. One git process reads every ref, the local ones last: with a process
  // for each one, the first ref could move unseen for as long as the others
  // take.
  async now(
    before: ReadonlyMap<string, string> | undefined,
  ): Promise<PushedRef[]> {
    const objects = await this.#objects([
      ...this.#trackingRefs(),
      ...this.#lines.map(({ line }) => line.localRef),
    ]);
    return this.#lines.map(({ line, tracking }) => {
      const { localRef, localSha, remoteRef, remoteSha } = line;
      const localNow = objects.get(localRef);
      const trackingNow =
        tracking === undefined ? undefined : objects.get(tracking);
      return {
        localRef: utf8(localRef),
        localSha,
        remoteRef: utf8(remoteRef),
        remoteSha,
        localNow,
        // A delete has no local ref.
        movedHere: !absent.test(localSha) && localNow !== localSha,
        trackingNow,
        movedThere:
          before !== undefined &&
          tracking !== undefined &&
          trackingNow !== before.get(tracking) &&
          trackingNow !== (absent.test(remoteSha) ? undefined : remoteSha),
      };
    });
  }

  #trackingRefs(): string[] {
    return this.#lines.flatMap(({ tracking }) => tracking ?? []);
  }

  // The object of each name that names one.
  async #objects(
    names: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const git = gitIn(
      this.#root,
      this.#environment,
      Buffer.from(names.map((name) => `${name}\n`).join(''), 'latin1'),
    );
    const answers = (
      await git('cat-file', '--batch-check=%(objectname)')
    ).split('\n');
    return new Map(
      names.flatMap((name, line) => {
        const answer = answers[line] ?? '';
        // For a name that names nothing, git writes the name and a reason.
        return /^[0-9a-f]+$/.test(answer) ? [[name, answer] as const] : [];
      }),
    );
  }
}

function utf8(name: string): string {
  return Buffer.from(name, 'latin1').toString();
}
