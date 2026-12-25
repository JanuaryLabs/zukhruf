import type { LogLevel } from './directives.generated.ts';
import type { Manager } from './manager.ts';
import type { CancelOptions } from './program.ts';
import { knownWord, unknownWord } from './states.ts';

/** systemd(1), `--log-target=`. */
export type LogTarget =
  | 'console'
  | 'console-prefixed'
  | 'kmsg'
  | 'journal'
  | 'journal-or-kmsg'
  | 'auto'
  | 'null';

const LOG_LEVELS = {
  emerg: true,
  alert: true,
  crit: true,
  err: true,
  warning: true,
  notice: true,
  info: true,
  debug: true,
} as const satisfies Record<LogLevel, true>;

const LOG_TARGETS = {
  console: true,
  'console-prefixed': true,
  kmsg: true,
  journal: true,
  'journal-or-kmsg': true,
  auto: true,
  null: true,
} as const satisfies Record<LogTarget, true>;

/** The settings of a running manager: its log, and the watchdogs of its services. */
export class ManagerSettings {
  readonly #manager: Manager;

  constructor(manager: Manager) {
    this.#manager = manager;
  }

  /** `log-level`. */
  async logLevel(options?: CancelOptions): Promise<LogLevel> {
    const word = await this.#read('log-level', options);
    return knownWord(LOG_LEVELS, 'log-level', word);
  }

  async setLogLevel(level: LogLevel, options?: CancelOptions): Promise<void> {
    await this.#manager.systemctl(['log-level', '--', level], options);
  }

  /** `log-target`. */
  async logTarget(options?: CancelOptions): Promise<LogTarget> {
    const word = await this.#read('log-target', options);
    return knownWord(LOG_TARGETS, 'log-target', word);
  }

  async setLogTarget(
    target: LogTarget,
    options?: CancelOptions,
  ): Promise<void> {
    await this.#manager.systemctl(['log-target', '--', target], options);
  }

  /** `service-watchdogs`: whether `WatchdogSec` of a service has its effect. */
  async serviceWatchdogs(options?: CancelOptions): Promise<boolean> {
    const word = await this.#read('service-watchdogs', options);
    if (word !== 'yes' && word !== 'no')
      throw unknownWord('service-watchdogs', word);
    return word === 'yes';
  }

  async setServiceWatchdogs(
    on: boolean,
    options?: CancelOptions,
  ): Promise<void> {
    await this.#manager.systemctl(
      ['service-watchdogs', '--', on ? 'yes' : 'no'],
      options,
    );
  }

  async #read(verb: string, options?: CancelOptions): Promise<string> {
    return (await this.#manager.systemctl([verb], options)).trimEnd();
  }
}
