export const IMAGE = 'busybox:1.37.0';

export const IMAGES = { lease: IMAGE, reaper: 'docker:28.5.2-cli' };

export const SLEEP = { Image: IMAGE, Cmd: ['sleep', '600'] };
