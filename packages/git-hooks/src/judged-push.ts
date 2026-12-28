import { isUtf8 } from 'node:buffer';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, StartError } from '@zukhruf/process';

import type { PushedRef } from './pushed-refs.ts';
import { type RefLine, absent } from './ref-update.ts';

interface JudgedPushOptions {
  readonly root: string;
  // The hook environment, for the git commands on the repo.
  readonly environment: NodeJS.ProcessEnv;
  // The name and the URL of the remote: the arguments of the hook.
  readonly remote: { readonly name: string; readonly url: string };
  // The standard input of the hook.
  readonly input: Buffer;
  readonly refs: readonly PushedRef[];
}

// What `send` did: the line that says it, or why git did not take the push.
export type Sending =
  | { readonly kind: 'sent'; readonly message: string }
  | { readonly kind: 'refused'; readonly reason: string };

const list = new Intl.ListFormat('en-GB');

// The variable that holds the mark of the hook run that asks the other hooks.
export const askedBy = 'ZUKHRUF_GIT_HOOKS_ASKED_BY';

// The push of the objects that the steps judged, which the hook sends itself
// when a ref moved while it ran (ADR 0002).
export class JudgedPush {
  readonly #options: JudgedPushOptions;

  constructor(options: JudgedPushOptions) {
    this.#options = options;
  }

  // Whether the refs and the remote allow to send the judged objects by their
  // shas. A delete has no object. An argument is UTF-8, so another name would
  // make a wrong ref.
  async isRepeatable(): Promise<boolean> {
    const { input, refs } = this.#options;
    return (
      isUtf8(input) &&
      refs.every(({ localSha }) => !absent.test(localSha)) &&
      (await this.#onlyGotCommits()) &&
      (await this.#hasOneUrl())
    );
  }

  // Runs every pre-push hook of the repo again on the lines that git gave this
  // one. Gives what they printed when one refuses the push, else undefined. Git
  // runs each hook, also after one that refused, and tells this hook nothing
  // about it. So without this run, the hook would send what another one refused.
  // By `mark` this hook knows its own push and accepts it; no hook is left out,
  // because a `git push` that another hook makes would leave it out too.
  async refusalOfOtherHooks(mark: string): Promise<string | undefined> {
    const { input, remote } = this.#options;
    await using folder = await new TemporaryFiles().directory(
      'git-hooks-push-',
    );
    const lines = join(folder.path, 'input');
    await writeFile(lines, input);
    const run = await this.#git(
      { ...this.#options.environment, [askedBy]: mark },
      'hook',
      'run',
      `--to-stdin=${lines}`,
      'pre-push',
      '--',
      remote.name,
      remote.url,
    );
    return run.ok ? undefined : run.stderr;
  }

  // Sends each judged object, by its sha, to its remote ref. A branch that
  // already got the judged commit from another push is not sent. The lease makes
  // git refuse a ref that is not where this checkout saw it, such as a branch
  // that another clone moved back. A lease also lets git drop commits and
  // replace tags, so `#onlyAdds` refuses that first. --no-verify, because each
  // pre-push hook accepted these lines already: this one, and the others in
  // `refusalOfOtherHooks`.
  async send(): Promise<Sending> {
    const { refs, remote } = this.#options;
    const held: PushedRef[] = [];
    const missing: PushedRef[] = [];
    for (const ref of refs)
      ((await this.#gotJudged(ref)) ? held : missing).push(ref);
    for (const ref of missing)
      if (!(await this.#onlyAdds(ref)))
        return {
          kind: 'refused',
          reason: `${ref.remoteRef} of the remote has what ${ref.localSha.slice(0, 7)} lacks`,
        };
    if (missing.length > 0) {
      const updates = missing.map(
        ({ localSha, remoteRef }) => `${localSha}:${remoteRef}`,
      );
      const push = await this.#git(
        this.#options.environment,
        'push',
        '--porcelain',
        '--no-verify',
        '--no-follow-tags',
        ...missing.map(
          (ref) => `--force-with-lease=${ref.remoteRef}:${lastSeen(ref)}`,
        ),
        remote.name,
        ...updates,
      );
      // The exit code is not enough: with push.recurseSubmodules=only, git
      // sends no ref and exits with 0. Each line is `<flag> TAB <from>:<to>
      // TAB <summary>`, and the flag `!` is a refusal (git-push(1)).
      const taken = new Set(
        push.stdout
          .split('\n')
          .filter((line) => !line.startsWith('!'))
          .map((line) => line.split('\t')[1]),
      );
      if (!push.ok || !updates.every((update) => taken.has(update)))
        return {
          kind: 'refused',
          reason: `${push.stderr}${push.stdout}`.trim(),
        };
    }
    return {
      kind: 'sent',
      message: [
        ...(missing.length > 0 ? [`sent ${named(missing, 'to')}`] : []),
        ...(held.length > 0
          ? [`the remote already has ${named(held, 'on')}`]
          : []),
      ].join('; '),
    };
  }

  // Whether each ref that moved, here or on the remote, is a branch, or HEAD,
  // that only got commits on top of what git gave the hook. After a reset, an
  // amend, a rename or a delete, somebody took commits back, and the send would
  // undo that. A tag never gets commits: one that moved is another tag.
  async #onlyGotCommits(): Promise<boolean> {
    for (const ref of this.#options.refs) {
      if (
        ref.movedHere &&
        (ref.localRef.startsWith('refs/tags/') ||
          !(await this.#isOnTop(ref.localNow, ref.localSha)))
      )
        return false;
      if (
        ref.movedThere &&
        !(await this.#isOnTop(ref.trackingNow, ref.remoteSha))
      )
        return false;
    }
    return true;
  }

  // Whether a ref that named `before`, or nothing, now names a commit on top
  // of it.
  async #isOnTop(now: string | undefined, before: string): Promise<boolean> {
    return (
      now !== undefined &&
      (absent.test(before) || (await this.#contains(now, before)))
    );
  }

  // Whether the remote has one push URL, the one that git gave this hook. Git
  // runs the hook once for each URL, but a push by name goes to all of them.
  // For a push to a URL, the name is the URL.
  async #hasOneUrl(): Promise<boolean> {
    const { name, url } = this.#options.remote;
    if (name === url) return true;
    const urls = await this.#git(
      this.#options.environment,
      'remote',
      'get-url',
      '--push',
      '--all',
      name,
    );
    return urls.ok && urls.stdout === `${url}\n`;
  }

  // Whether another push brought the judged commit, or a descendant of it, to
  // the remote branch while the hook ran. A branch that held one before the
  // push is a rewind, which only a forced push does, so it does not count.
  async #gotJudged({
    localSha,
    remoteSha,
    trackingNow,
    movedThere,
  }: PushedRef): Promise<boolean> {
    if (!movedThere || trackingNow === undefined) return false;
    if (trackingNow === localSha) return true;
    return (
      (await this.#contains(trackingNow, localSha)) &&
      !(await this.#contains(remoteSha, localSha))
    );
  }

  // Whether the judged object only adds to what the remote ref named: a new ref,
  // or a branch whose commits it contains.
  async #onlyAdds(ref: PushedRef): Promise<boolean> {
    const seen = lastSeen(ref);
    return (
      seen === '' ||
      (!ref.remoteRef.startsWith('refs/tags/') &&
        (await this.#contains(ref.localSha, seen)))
    );
  }

  // An object that is not in the repo counts as one that does not contain it.
  async #contains(sha: string, commit: string): Promise<boolean> {
    return (
      await this.#git(
        this.#options.environment,
        'merge-base',
        '--is-ancestor',
        commit,
        sha,
      )
    ).ok;
  }

  // A command that the system cannot start, as with more refs than a command
  // line can hold, counts as one that failed.
  async #git(
    env: NodeJS.ProcessEnv,
    ...args: string[]
  ): Promise<{
    readonly ok: boolean;
    readonly stdout: string;
    readonly stderr: string;
  }> {
    const { root } = this.#options;
    try {
      const { exitCode, stdout, stderr } = await new Command('git', args, {
        env,
        clock: globalThis,
        cwd: root,
      }).run();
      return { ok: exitCode === 0, stdout, stderr };
    } catch (error) {
      if (error instanceof StartError)
        return { ok: false, stdout: '', stderr: error.message };
      throw error;
    }
  }
}

// The object that the remote ref named when this checkout saw it last, or
// nothing for a ref that was not there.
function lastSeen({ movedThere, trackingNow, remoteSha }: PushedRef): string {
  return (
    (movedThere ? trackingNow : undefined) ?? remoteSha.replace(absent, '')
  );
}

function named(refs: readonly RefLine[], preposition: string): string {
  return list.format(
    refs.map(
      ({ localSha, remoteRef }) =>
        `${localSha.slice(0, 7)} ${preposition} ${remoteRef}`,
    ),
  );
}
