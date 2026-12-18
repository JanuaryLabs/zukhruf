# Recipe: Stop work before the system sleeps

**Use case.** A background program on a Mac (a launchd job, a sync service) starts work on a timer or on a change. A sleeping MacBook makes a dark wake about every 17 minutes: the CPU runs for a few seconds with the display off, and the system sleeps again. Work that starts in a dark wake, or that is in flight when the system sleeps, freezes in the middle: its network requests and database sessions die, and the next run finds it failed. The program must start no work outside a full wake, stop its work before each sleep, and start again on the next full wake.

**What you need.** A Mac with the newest macOS, and `@zukhruf/powerd`.

## The steps

1. Start a monitor with `new PowerHelper(path).start()`, and read `power.state.system` before you start work.
2. On `willSleep`, abort the work, and give `waitUntil()` the promise that settles when the work has stopped.
3. On a `change` to `fullWake`, start the work again.

## The program

The program stands for a background service: its "work" is an `AbortController`, and its cleanup takes 2 seconds.

```ts title="stop-work.ts"
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { PowerHelper } from '@zukhruf/powerd';

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

const helper = new PowerHelper(
  fileURLToPath(import.meta.resolve('@zukhruf/powerd/helper')),
);
await using power = await helper.start();
log(`state ${JSON.stringify(power.state)}`);

let work = new AbortController();
power.on('willSleep', (sleep) => {
  log(`willSleep from ${sleep.from}: stop the work`);
  work.abort(new Error('the system sleeps'));
  // The cleanup of the stopped work: powerd waits for it, at most 28 s.
  sleep.waitUntil(setTimeout(2000).then(() => log('the work has stopped')));
});
power.on('change', ({ previous, current }) => {
  log(`change ${previous.system} -> ${current.system}`);
  if (current.system === 'fullWake' && work.signal.aborted) {
    work = new AbortController();
    log('full wake: start the work again');
  }
});

await once(process, 'SIGINT');
```

Output on a Mac mini with macOS 27.2.1, put to sleep with `pmset sleepnow` and woken by `sudo pmset schedule wake` 68 seconds later (the times change from run to run):

```
2026-12-18T12:50:21.970Z state {"system":"fullWake","source":"ac","thermal":"nominal"}
2026-12-18T12:50:25.171Z change fullWake -> darkWake
2026-12-18T12:50:30.207Z willSleep from darkWake: stop the work
2026-12-18T12:50:30.207Z change darkWake -> sleep
2026-12-18T12:50:32.210Z the work has stopped
2026-12-18T12:51:38.289Z change sleep -> darkWake
2026-12-18T12:51:38.752Z change darkWake -> fullWake
2026-12-18T12:51:38.752Z full wake: start the work again
```

`pmset -g log` for the same minutes (local time, +03:00):

```
2026-12-18 15:50:30 +0300 Sleep               	Entering Sleep state due to 'Software Sleep pid=12148':TCPKeepAlive=active Using AC (Charge:0%) 68 secs
2026-12-18 15:50:33 +0300 PM Client Acks      	Delays to Sleep notifications: [com.apple.bluetooth.sleep is slow(1664 ms)] [zukhruf-power-events is slow(2046 ms)]
2026-12-18 15:51:38 +0300 Wake                	Wake from Deep Idle [CDNVA] : due to NUB.SPMI0Sw3IRQ nub-spmi.0x02 rtc/HID Activity Using AC (Charge:0%)
```

## What the output shows

- **A sleep goes through a dark wake.** `pmset sleepnow` turned the display off first (`fullWake -> darkWake`), and the system slept from the dark wake. The public `IORegisterForSystemPower` gives no notice of that sleep; IOPMConnection does ([ADR 0002](../adr/0002-the-system-power-state-comes-from-iopmconnection.md)).
- **powerd waited for the work.** The cleanup ended 2.003 s after `willSleep`, and powerd logged `zukhruf-power-events is slow(2046 ms)`: the system slept only after the promise given to `waitUntil()` settled.
- **A wake goes through a dark wake too.** The system was in a dark wake for 0.46 s before the full wake. A program that started work on any wake would have started it there.

## Things to know

- **The wait is bounded by macOS.** A promise that never settles holds the sleep for 28 s, then powerd sleeps anyway and logs `zukhruf-power-events timed out(28004 ms)` ([ADR 0004](../adr/0004-a-will-sleep-waits-for-the-promises-given-to-waituntil.md)). Make the cleanup shorter than that.
- **Call `waitUntil()` in the listener.** A call after the listeners returned throws `InvalidStateError`, as `ExtendableEvent.waitUntil()` of the web does.
- **An app bundle gives its own path.** An app copies the helper to `Contents/Helpers`, signs it with its Developer ID, and gives that path to `PowerHelper` ([README](../../README.md#run-the-helper-from-an-app-bundle)).
