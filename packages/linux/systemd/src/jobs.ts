import type { Manager } from './manager.ts';
import { type UnitName, isUnitName } from './names.ts';
import type { CancelOptions } from './program.ts';

export interface Job {
  readonly id: number;
  readonly unit: UnitName;
  readonly type: string;
  readonly state: 'waiting' | 'running';
}

/** A job as another one names it. systemd does not say its state there. */
export type RelatedJob = Omit<Job, 'state'>;

export interface OrderedJob extends Job {
  /** The jobs that have to end before this one begins. A job that is `running` waits for none of them any more. */
  readonly waitsFor: readonly RelatedJob[];
  /** The jobs that wait for the end of this one. */
  readonly blocks: readonly RelatedJob[];
}

/** The queue of a manager. */
export class Jobs {
  readonly #manager: Manager;

  constructor(manager: Manager) {
    this.#manager = manager;
  }

  /** `list-jobs`. */
  async list(options?: CancelOptions): Promise<readonly Job[]> {
    const lines = await this.#lines([], options);
    return lines.map(parseJob);
  }

  /** `list-jobs --before --after`: the queue, with what systemd itself says about its order. `After=` alone does not say it: a job waits only for other jobs, and a stop goes before a start. systemctl asks for each job by itself, so a job that `waitsFor` names can be gone from the queue, or not be in it yet. */
  async order(options?: CancelOptions): Promise<readonly OrderedJob[]> {
    const queue: {
      job: Job;
      waitsFor: RelatedJob[];
      blocks: RelatedJob[];
    }[] = [];
    const lines = await this.#lines(['--before', '--after'], options);
    for (const [index, line] of lines.entries()) {
      const related = parseRelatedJob(line);
      const last = queue.at(-1);
      if (related === undefined || last === undefined)
        queue.push({ job: parseJob(line, index), waitsFor: [], blocks: [] });
      else last[related.relation].push(related.job);
    }
    return queue.map(({ job, waitsFor, blocks }) => ({
      ...job,
      waitsFor,
      blocks,
    }));
  }

  /** The verb prints its columns also with `--output=json`. */
  async #lines(
    flags: readonly string[],
    options?: CancelOptions,
  ): Promise<readonly string[]> {
    const stdout = await this.#manager.systemctl(
      ['list-jobs', ...flags, '--plain', '--no-legend', '--full'],
      options,
    );
    return stdout.split('\n').filter((line) => line !== '');
  }

  /** `cancel`. Rejects when one of the jobs is not in the queue, after it cancelled the others. */
  async cancel(
    ids: readonly [number, ...number[]],
    options?: CancelOptions,
  ): Promise<void> {
    await this.#manager.systemctl(
      ['cancel', '--', ...ids.map(String)],
      options,
    );
  }

  /** `cancel` with no job: each one of the queue. */
  async cancelAll(options?: CancelOptions): Promise<void> {
    await this.#manager.systemctl(['cancel'], options);
  }
}

/** A line below a job, which begins with the sign of a tree also with `--plain`. undefined: the line is no such one. */
function parseRelatedJob(
  line: string,
): { relation: 'waitsFor' | 'blocks'; job: RelatedJob } | undefined {
  const [, words, id, unit, type] =
    /^\S+\s+(waiting for|blocking) job (\d+) \((\S+)\/([a-z-]+)\)\s/.exec(
      line,
    ) ?? [];
  if (!isUnitName(unit) || type === undefined) return undefined;
  return {
    relation: words === 'blocking' ? 'blocks' : 'waitsFor',
    job: { id: Number(id), unit, type },
  };
}

function parseJob(line: string, index: number): Job {
  const [id, unit, type, state] = line.trim().split(/ +/);
  if (
    id === undefined ||
    !isUnitName(unit) ||
    type === undefined ||
    (state !== 'waiting' && state !== 'running')
  )
    throw new Error(
      `systemctl list-jobs gave line ${index}, which this package does not know`,
    );
  return { id: Number(id), unit, type, state };
}
