/** The image of each lease: `sh`, `cat`, `head`, `timeout` and `mkfifo`, and nothing else that a lease needs. */
export const LEASE_IMAGE = 'busybox:1.37.0';

/** The image of the reaper of this process: the official Docker CLI. */
export const REAPER_IMAGE = 'docker:28.5.2-cli';
