import type { LastExit } from './last-exit.ts';

/** What `launchctl print` shows of one service. */
export type ServiceState =
  | { readonly state: 'not loaded' }
  | {
      readonly state: 'running';
      readonly pid: number;
      readonly lastExit: LastExit;
    }
  | { readonly state: 'not running'; readonly lastExit: LastExit };
