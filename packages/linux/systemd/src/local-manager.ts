import { lstat, mkdir } from 'node:fs/promises';
import { posix } from 'node:path';

import { type Clock, ErrGroup, delay, poll } from '@zukhruf/async';
import { FileLock, createExclusive } from '@zukhruf/fs';

import type { UnitRelation } from './directives.generated.ts';
import {
  CallerUnitError,
  PermissionDeniedError,
  ProgramFailedError,
  UnitShadowedError,
} from './errors.ts';
import { Jobs, type OrderedJob } from './jobs.ts';
import { type Connection, Manager, type OwnConnection } from './manager.ts';
import {
  type AbsolutePath,
  type UnitName,
  instanceName,
  isAbsolutePath,
  isUnitName,
} from './names.ts';
import type { CancelOptions, SystemdOptions } from './program.ts';
import { Timer, type TimerName } from './timer.ts';
import {
  DropInFolders,
  UnitDirectory,
  type UnitFolder,
  WrittenDirectory,
  checkFirst,
  checkReplaceable,
  checkedDropIns,
  checkedTexts,
  hasBytes,
  hasInstallSection,
  isDropInId,
  isFileName,
  isTemplate,
  isUnitFileName,
  makeFolder,
  maskedError,
  permitted,
  places,
  presetVendors,
  statsIfThere,
} from './unit-directory.ts';
import type { DropIn, DropInId, UnitFile } from './unit-file.ts';
import type { RuntimeOptions, UnitFileName } from './unit-files.ts';
import { Unit, runtimeFlags } from './unit.ts';
import type { ManagerKind } from './values.ts';

/** A manager of this machine, with the folder of its unit files. The package exports the type only. */
export abstract class LocalManager<
  M extends ManagerKind,
  C extends OwnConnection,
>
  extends Manager<C>
  implements UnitFolder<M>
{
  readonly #clock: Clock;

  constructor(connection: C, options: SystemdOptions) {
    super(connection, options);
    this.#clock = options.clock;
  }

  abstract folder(options?: RuntimeOptions): Promise<AbsolutePath>;

  /** The folders that the manager reads, first the one that wins. systemctl puts one with a space or a sign of the shell in double quotes, with a `\` before `"`, `\`, `$` and the backtick. */
  protected async unitPath(
    options?: CancelOptions,
  ): Promise<readonly AbsolutePath[]> {
    const { UnitPath } = await this.show(['UnitPath'], options);
    return Array.from(UnitPath.matchAll(/"(?:[^"\\]|\\.)*"|\S+/g), ([word]) =>
      word.startsWith('"')
        ? word.slice(1, -1).replaceAll(/\\(.)/g, '$1')
        : word,
    ).filter(isAbsolutePath);
  }

  /**
   * Writes each unit file whose bytes differ, reloads the manager, restarts each unit that has an [Install] section and changed, and then enables all of them together.
   *
   * A list in the runtime folder of the manager has the units that a call began to change, until the call finished. The next install restarts a unit of the list, and one that is not enabled, whatever else says that it is up to date. It also starts the units outside the call that the stop of the unfinished call took down, also one that somebody stopped by hand since. The service of a changed socket stops with it and waits for a client, also when the file is the same and only the socket is down, but it starts again when it ran and a unit of the call that has an [Install] section has `Requisite=` for it. What systemd would not load from the new file, and a call from inside a unit that it would restart, rejects before anything changes. Some calls that would stop or restart the unit of the caller show it only after the reload, such as one with a new file that names that unit, or one that pulls in a unit that conflicts with it: then the call rejects there, before it stops or starts a unit. `found` of `CallerUnitError` has the causes. While the unit of the caller starts, stops or reloads, a job of the call can wait for it: then the call rejects, and systemd does that job when the unit is through. A later failure is not rolled back: call it again, or `uninstall()`. Two calls on one manager wait for each other.
   *
   * The files are not yet written as drafts first and put in place later, with `PendingFile` of `@zukhruf/fs` (zukhruf #10548), so a full disk is met after the changed units are disabled. The same call again repairs that.
   */
  async install(
    files: readonly [UnitFile<M>, ...UnitFile<M>[]],
    options?: RuntimeOptions,
  ): Promise<void> {
    const texts = checkedTexts(files);
    const names = [...texts.keys()];
    using held = await this.#lock(options);
    const directory = await this.#directory(options);
    await checkReplaceable(this, names, directory, options);
    await checkFirst(
      this,
      names,
      directory,
      await this.#foldersBefore(options),
      options,
    );
    const old = new Map<UnitFileName, Buffer | undefined>();
    for (const name of names) old.set(name, await directory.bytes(name));
    const changed = new Map(
      [...texts].filter(([name, text]) => !hasBytes(old.get(name), text)),
    );
    const templates = names.filter(isTemplate);
    const caller = await this.#callerUnit(options);
    const plans = await this.#plans(
      { texts, old, unfinished: await held.unfinished() },
      options,
    );
    const restarting = plans
      .filter((plan) => plan.canRestart())
      .map(({ unit }) => unit);
    const dropped = plans
      .filter(({ need }) => need === 'dropped')
      .map(({ unit }) => unit);
    // The write replaces the only text that names them, so the list keeps them
    // for the next call.
    const oldServices = [
      ...causedBy(
        await held.listed('stop-list'),
        restarting.map(({ name }) => name),
      ),
      ...(await this.#socketServices(restarting.filter(isSocket), options)),
    ];
    if (caller !== undefined) {
      // Also one that is down: its restart restarts what requires it. When only
      // the new file lets systemd restart a unit, the check after the reload
      // rejects.
      const taken = plans
        .filter((plan) => plan.canRestart() && !plan.refusesRestart())
        .map(({ unit }) => unit);
      await this.#checkCaller(
        {
          caller,
          found: 'before the write',
          restarted: await this.#withRestarted(taken, [], options),
          stopped: await this.#stoppable(
            [
              ...taken.filter(isSocket),
              ...dropped,
              ...this.#distinct(oldServices.map(({ unit }) => unit)),
            ],
            options,
          ),
        },
        options,
      );
    }

    await directory.removeDrafts(names);
    if (changed.size > 0) await directory.make();
    options?.signal?.throwIfAborted();
    const unfinished = plans.filter(
      ({ need }) => need === 'unsettled' || need === 'dropped',
    );
    await held.begin(
      unfinished.map(({ name }) => name),
      oldServices,
    );
    // A unit is enabled only after it started from its new file. This also
    // takes the symlinks of the old [Install] away, which `enable` does not.
    await this.#run(
      'disable',
      unfinished.filter((plan) => plan.hasOldLinks()).map(({ name }) => name),
      options,
      runtimeFlags(options),
    );
    options?.signal?.throwIfAborted();
    // Nothing that can take long and no abort between two writes, so a kill
    // rarely leaves a part of the set.
    for (const [name, text] of changed)
      await directory.write(name, text, this.#clock);

    if (changed.size > 0 || templates.length > 0) await this.reload(options);
    const loaded = await Promise.all(
      plans.map(async (plan) => ({
        plan,
        now: await plan.unit.installFacts(options),
      })),
    );
    // systemd starts no unit that it did not load, so this only gives the reason.
    // `enable` would take a refused unit with exit code 0.
    for (const { plan, now } of loaded) {
      checkLoaded(directory, plan.name, now);
      if (now.LoadState !== 'loaded') await plan.unit.start(options);
    }
    for (const template of templates) {
      // `show` refuses a template. This instance has no file of its own.
      const instance = instanceName(template, 'zukhruf-systemd');
      const now = await this.#unit(instance).installFacts(options);
      if (now.LoadState === 'masked')
        throw await maskedError(this, template, options);
      checkLoaded(directory, template, now);
    }

    const startable = loaded.filter(
      ({ plan, now }) => plan.hasInstall && now.CanStart === 'yes',
    );
    const restarted = startable
      .filter(({ plan, now }) => plan.isRestarted(now))
      .map(({ plan }) => plan.unit);
    const sockets = restarted.filter(isSocket);
    // systemd starts no socket whose service is active, and a client that
    // connects starts the service again. So both stop in one call. A service
    // that only the old file names still holds the address of the socket.
    const socketServices = [
      ...causedBy(
        oldServices,
        sockets.map(({ name }) => name),
      ),
      ...(await this.#socketServices(sockets, options)),
    ];
    const services = this.#distinct(socketServices.map(({ unit }) => unit));
    const stopped = [...sockets, ...services, ...dropped];
    const listed = causedBy(await held.listed('start-list'), names);
    // One look for both answers. With two, a service that starts between them
    // neither ran nor was left down, and this call stops it for good.
    const seen = await this.#facts(
      this.#distinct([
        ...stopped.map(({ name }) => name),
        ...listed.map(({ unit }) => unit),
      ]),
      options,
    );
    const running = stopped.filter(({ name }) =>
      seen.some(({ unit, facts }) => unit.name === name && isStoppable(facts)),
    );
    const leftDown = listed.filter((line) =>
      seen.some(
        ({ unit, facts }) => unit.name === line.unit && isLeftDown(facts),
      ),
    );
    const takenDown = await this.#takenDown(
      [
        ...[...sockets, ...dropped].map(({ name }) => ({
          cause: name,
          unit: name,
        })),
        ...socketServices,
      ].filter(({ unit }) => running.some(({ name }) => name === unit)),
      stopped,
      options,
    );
    // The service of a changed socket waits for a client. But a unit of the call
    // with `Requisite=` fails without it, so one that ran, now or before a call
    // that did not finish, starts again with its socket. With one that never
    // ran, that start fails: this is what `Requisite=` means.
    const servicesBack = await this.#requisites(
      services.filter(
        ({ name }) =>
          running.some((unit) => unit.name === name) ||
          leftDown.some(({ unit }) => unit === name),
      ),
      startable.map(({ plan }) => plan.unit),
      options,
    );
    // systemd 259 queues each name by itself, so a service that comes first can
    // be up before its socket.
    const restarts = this.#distinct(
      [
        ...sockets,
        ...servicesBack,
        ...restarted.filter((unit) => !isSocket(unit)),
      ].map(({ name }) => name),
    );
    const isHandled = ({ name }: { name: UnitName }) =>
      [...restarts, ...dropped].some((unit) => unit.name === name);
    const toStart = (isAfterStop: boolean) =>
      [
        ...startable
          .filter(
            ({ plan }) =>
              plan.need !== 'settled' ||
              // What a stop of this call took down with it comes back.
              (isAfterStop && plan.ranBefore()),
          )
          .map(({ plan }) => plan.unit),
        ...this.#distinct([...takenDown, ...leftDown].map(({ unit }) => unit)),
      ]
        // The unit of the caller runs, also when it is starting and so not
        // `active` yet. A start would join the job that waits for this process.
        .filter((unit) => !isHandled(unit) && unit.name !== caller);
    if (caller !== undefined) {
      const starting = toStart(running.length > 0);
      const pulledIn = await this.#withPulledIn(
        await this.#withRestarted(restarts, [], options),
        options,
      );
      // Before the reload, systemd did not know what the new files name. The
      // units stay on the list, so a call from another place finishes them.
      await this.#checkCaller(
        {
          caller,
          found: 'after the reload',
          restarted: await this.#withRestarted(restarts, pulledIn, options),
          stopped: [
            ...running,
            ...(await this.#conflicting(
              [...pulledIn, ...(await this.#withPulledIn(starting, options))],
              options,
            )),
          ],
        },
        options,
      );
      if (running.length > 0)
        await this.#tryStart([...restarts, ...starting], caller, options);
    }
    const startedAgain = [
      ...takenDown,
      ...socketServices.filter(({ unit }) =>
        servicesBack.some(({ name }) => name === unit),
      ),
    ];
    // Asked before the stop: between the stop and the restart, each question
    // gives a client time to start the service of the socket, which then cannot
    // start. Only `#stopRunning()` asks there, for what started again. A unit that
    // runs counts too when it restarts here: on systemd 259, a restart that comes
    // later restarts the units that name it a second time.
    const restartOrder = await this.#startOrder(
      {
        own: restarts,
        outside: [],
        stopping: new Set([
          ...(await this.#withDependents(running, STOPPED_WITH, options)),
          ...restarts.map(({ name }) => name),
        ]),
      },
      options,
    );
    // Only now, because a call that rejects before the stop took nothing down.
    if (startedAgain.length > 0) await held.startAgain(startedAgain);
    // At its start limit, a unit starts only after `reset-failed`: also the
    // service of a socket, which the next client starts. That verb unloads a
    // timer, and its last run is forgotten. The limit of a timer passes by
    // itself. systemd keeps a transient unit that failed only for its failure, so
    // that verb would end it for good. The stop can make it fail, so it gets the
    // verb before the stop, and only while it is `active`. In another state, its
    // program can have failed already, as while `ExecStopPost=`, `ExecStartPost=`
    // or `ExecReload=` still runs. Which units are transient was asked before the
    // stop, for the same reason as the order.
    const transient = [
      ...seen.map(({ unit, facts }) => ({ unit: unit.name, facts })),
      ...takenDown,
    ].filter(({ facts }) => facts.Transient === 'yes');
    await this.#clearFailures(
      transient
        .filter(({ facts }) => facts.ActiveState === 'active')
        .map(({ unit }) => unit),
      options,
    );
    const didStop = await this.#stopRunning(stopped, caller, options);
    const started = toStart(didStop);
    await this.#clearFailures(
      [
        ...new Set(
          [...restarted, ...services, ...started].map(({ name }) => name),
        ),
      ].filter(
        (name) =>
          !isTimerName(name) && !transient.some(({ unit }) => unit === name),
      ),
      options,
    );
    // Also a unit that is down gets a `restart`. With a `start` of its own, a
    // oneshot service runs twice when a unit of the call requires it: once for
    // each of the two verbs.
    await this.#runJobs('restart', restartOrder, caller, options);
    const isOfCall = (unit: { readonly name: UnitName }) =>
      names.some((name) => name === unit.name);
    await this.#startThere(
      {
        own: started.filter(isOfCall),
        outside: started.filter((unit) => !isOfCall(unit)),
        caller,
      },
      options,
    );

    // Last, because each follows `Also=` to a unit that would not have started
    // yet. First the instances: `reenable` can take the symlinks of a unit of
    // the call, and `enable` gives them back.
    for (const template of templates)
      await this.#run(
        'reenable',
        await this.#enabledInstances(directory, template, options),
        options,
        runtimeFlags(options),
      );
    const installable = plans.filter(({ hasInstall }) => hasInstall);
    // Also a settled unit: the `disable` can have taken its symlink.
    await this.#run(
      'enable',
      installable.map(({ name }) => name),
      options,
      [...runtimeFlags(options), '--no-reload'],
    );
    const facts = await this.#facts(
      installable.map(({ unit }) => unit),
      options,
    );
    if (
      facts.some(
        ({ facts: { NeedDaemonReload } }) => NeedDaemonReload === 'yes',
      )
    )
      await this.reload(options);
    // First, because after a kill between the two, only a unit that is still
    // unfinished counts as dropped again.
    await held.stayDown(dropped.map(({ name }) => name));
    await held.finish(names);
  }

  /**
   * Stops and disables the units, and removes their files, their failures and what their timers remember. Drop-ins stay, also those of `setProperties()`.
   *
   * A symlink or a mask of one of the names is somebody else's, and stays. But a symlink that points at nothing or at itself, or that is behind more than 40 symlinks, counts as no file: the call can remove it, or reject (zukhruf #11075). A file of the same name that stays in the other folder of an install keeps its symlinks, but its unit stops too. A unit of the vendor that a file replaced is enabled or disabled again as the presets of the machine say, and is not started. A unit of these names that runs with no file, as an earlier call can leave one, ends. When it rejects, the next call goes on. A call from inside a unit that it would stop rejects before anything changes. A call whose stop waits for the unit of the caller, as from `ExecStop=`, rejects when the units are disabled, and systemd stops them when that unit has stopped. Two calls on one manager wait for each other.
   */
  async uninstall(
    names: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<void> {
    // systemd has no unit of another name, so there is nothing to remove.
    const wanted = [...new Set(names)].filter(isFileName);
    using held = await this.#lock(options);
    const directory = await this.#directory(options);
    const installed = new Set(await directory.installed());
    const present = wanted.filter((name) => installed.has(name));
    const absent = wanted.filter((name) => !installed.has(name));
    const { persistent, runtime } = places(options);
    const other = options?.runtime === true ? persistent : runtime;
    const gone = await this.#without(present, other);
    const units = await this.#startedFrom(present, options);
    const caller = await this.#callerUnit(options);
    if (caller !== undefined) {
      const found = await this.#facts(
        [...units, ...(await this.#orphans(absent, options))],
        options,
      );
      await this.#checkCaller(
        {
          caller,
          found: 'before the write',
          restarted: [],
          // Also one that refuses a stop: it stops when its file is gone.
          stopped: found
            .filter(({ facts }) => isRunning(facts.ActiveState))
            .map(({ unit }) => unit),
        },
        options,
      );
    }

    await this.#disable(present, options);
    // Somebody can enable a unit in the other place by hand. With no file
    // there, that symlink would point at nothing.
    await this.#disable(gone, other);
    await this.#stopRunning(units, caller, options);
    for (const unit of units) await this.#forget(unit, options);

    options?.signal?.throwIfAborted();
    for (const name of present) await directory.remove(name);
    await directory.removeDrafts(wanted);
    await this.reload(options);
    await this.#endOrphans({ names: wanted, removed: units, caller }, options);
    const lost = await this.#without(
      await this.#without(absent, options),
      other,
    );
    await held.finish([...gone, ...lost]);
    const templates = [...present, ...lost].filter(isTemplate);
    await held.forget([
      ...units.map(({ name }) => name),
      ...lost,
      ...(await this.#listedInstances(held, templates, options)),
    ]);
    await presetVendors(this, gone, options);
  }

  async installed(options?: RuntimeOptions): Promise<readonly UnitFileName[]> {
    const directory = await this.#directory(options);
    return directory.installed();
  }

  /**
   * Writes each drop-in whose bytes differ, and then always reloads the manager, once: one for a type or a name prefix names no unit that could say whether a reload is missing.
   *
   * It starts, restarts, enables and disables nothing. A symlink at the place of a drop-in or of its folder, and a drop-in of the same path that systemd reads first, reject before anything changes. A later failure is not rolled back: call it again, or `uninstallDropIns()`.
   */
  async installDropIns(
    files: readonly [DropIn<M>, ...DropIn<M>[]],
    options?: RuntimeOptions,
  ): Promise<void> {
    const texts = checkedDropIns(files);
    using _held = await this.#lock(options);
    const dropIns = await this.#dropIns(options);
    // systemd says nothing about the one that it leaves out, and one for a type
    // or a name prefix names no unit to ask.
    for (const folder of await this.#foldersBefore(options))
      await new DropInFolders(folder).checkHidesNone(texts);
    await dropIns.write(texts, this.#clock);
    await this.reload(options);
  }

  /** Removes the drop-ins and always reloads the manager, once. Their folders stay, and so does a symlink, which is somebody else's. When it rejects, the next call goes on. */
  async uninstallDropIns(
    ids: readonly DropInId[],
    options?: RuntimeOptions,
  ): Promise<void> {
    // systemd reads no drop-in of another name, so there is nothing to remove.
    const wanted = ids.filter(isDropInId);
    using _held = await this.#lock(options);
    const dropIns = await this.#dropIns(options);
    await dropIns.remove(wanted);
    await this.reload(options);
  }

  async installedDropIns(
    options?: RuntimeOptions,
  ): Promise<readonly DropInId[]> {
    const dropIns = await this.#dropIns(options);
    return dropIns.installed();
  }

  async #directory(options?: RuntimeOptions): Promise<UnitDirectory> {
    return new UnitDirectory(await this.folder(options));
  }

  /** The folders of the drop-ins that this manager writes. The ones that systemd reads first are not among them. */
  async #dropIns(options?: RuntimeOptions): Promise<DropInFolders> {
    return new DropInFolders(await this.folder(options));
  }

  /**
   * Holds the lock of this manager until the disposal. One lock serves both folders, because they feed one set of units.
   *
   * `createExclusive` tells a folder that the process may not write from one that is missing, which `FileLock.open` does not. That line goes when zukhruf #10566 is fixed. It opens no file that is there: a second descriptor of the lock file would end the lock of this process.
   */
  async #lock(options?: CancelOptions): Promise<HeldManager> {
    const folder = await this.folder({ ...options, runtime: true });
    // /run/zukhruf-systemd, or that name in /run/user/<uid>: gone after a
    // reboot, and in no folder that systemd reads.
    const state = new StateDirectory(
      posix.resolve(folder, '../..', 'zukhruf-systemd'),
    );
    await state.make();
    // This look rejects for a user whom the folder does not let in.
    const file = await statsIfThere(lstat(state.at('lock')));
    await state.checkPrivate();
    if (file === undefined)
      await permitted(
        createExclusive(state.at('lock'), '', { clock: this.#clock }),
      );
    using opened = new DisposableStack();
    const lock = opened.use(FileLock.open(state.at('lock')));
    await poll(async () => (lock.tryLock() ? lock : undefined), {
      interval: LOCK_POLL_MS,
      signal: options?.signal,
      clock: this.#clock,
    });
    return new HeldManager(state, opened.move(), this.#clock);
  }

  /** What each unit needs. A manager that did not read the files of a killed install yet would give the facts of the old ones, so it reads them first. */
  async #plans(
    { texts, old, unfinished }: InstallInput,
    options?: RuntimeOptions,
  ) {
    const units = [...texts.keys()]
      .filter((name) => !isTemplate(name))
      .map((name) => this.#unit(name));
    const before = await this.#facts(units, options);
    const isStale = before.some(
      ({ unit, facts }) =>
        facts.NeedDaemonReload === 'yes' ||
        (facts.LoadState === 'not-found' && old.get(unit.name) !== undefined),
    );
    if (isStale) await this.reload(options);
    const read = isStale ? await this.#facts(units, options) : before;
    return Promise.all(
      read.map(async ({ unit, facts }, index) => {
        const bytes = old.get(unit.name);
        const text = texts.get(unit.name) ?? '';
        const replaced = bytes?.toString() ?? (await loadedText(facts));
        return new UnitPlan(
          unit,
          {
            before: before[index]?.facts ?? facts,
            facts,
            hadInstall: hasInstallSection(replaced),
            hasInstall: hasInstallSection(text),
            isChanged: !hasBytes(bytes, text),
            isUnfinished: unfinished.has(unit.name),
            isBlocked: await this.#isBlocked(unit, facts, options),
          },
          options,
        );
      }),
    );
  }

  /** Whether the unit is a socket that is down while its service runs. systemd starts it only after that service stopped. */
  async #isBlocked(
    unit: InstalledUnit<UnitFileName, C>,
    { ActiveState }: InstallFacts,
    options?: CancelOptions,
  ): Promise<boolean> {
    if (!isSocket(unit) || ActiveState === 'active') return false;
    const services = await unit.socketServices(options);
    const running = await this.#stoppable(
      this.#distinct(services.map(({ unit: name }) => name)),
      options,
    );
    return running.length > 0;
  }

  /** The folders whose files hide those in the folder of these options. A manager that does not read that folder at all, as with a SYSTEMD_UNIT_PATH of its own, gives each of its folders. */
  async #foldersBefore(
    options?: RuntimeOptions,
  ): Promise<readonly AbsolutePath[]> {
    const own = posix.normalize(await this.folder(options));
    const folders = await this.unitPath(options);
    const index = folders.findIndex(
      (folder) => posix.normalize(folder) === own,
    );
    return index === -1 ? folders : folders.slice(0, index);
  }

  /**
   * Rejects when a stop or a restart of this call would reach the unit that this process runs in. The call would end itself, and the next one too.
   *
   * systemd has no dry run of a transaction, so the answer comes from the relations that systemd reports. A stop goes on over `STOPPED_WITH`, also behind a unit that is down. A restart goes as far as `#withRestarted()` says. Where the relations cannot tell, the call is refused: somebody can make a refused call again from elsewhere, and a call that ends its own process stops in the middle.
   */
  async #checkCaller(
    {
      caller,
      found,
      restarted,
      stopped,
    }: {
      readonly caller: UnitName;
      readonly found: CallerUnitError['found'];
      /** Each unit that gets a restart, also over another one. */
      readonly restarted: readonly InstalledUnit<UnitName, C>[];
      /** The units that get a stop of their own. */
      readonly stopped: readonly InstalledUnit<UnitName, C>[];
    },
    options?: CancelOptions,
  ): Promise<void> {
    // A restart gives this one relation on as a stop.
    const told = await Promise.all(
      restarted.map(({ name }) =>
        this.#related(name, ['PropagatesStopTo'], options),
      ),
    );
    const ended = await this.#withDependents(
      [...stopped, ...this.#distinct(told.flat())],
      STOPPED_WITH,
      options,
    );
    if (ended.includes(caller) || restarted.some(({ name }) => name === caller))
      throw new CallerUnitError(caller, found);
  }

  /**
   * The unit of this manager that this process runs in, as `systemctl whoami` says. There is none when the manager knows no unit for the process, and when systemd is older than 254 and does not know the verb. Any other failure is no answer, so the call rejects, and nothing has changed yet.
   *
   * Only the manager of the call is asked, because it stops no unit of another one. For the system manager, a service of a user manager is `user@<uid>.service`; a user manager knows no unit for a service of the system.
   */
  async #callerUnit(options?: CancelOptions): Promise<UnitName | undefined> {
    try {
      return await this.unitByPid(process.pid, options);
    } catch (error) {
      if (
        error instanceof ProgramFailedError &&
        (IN_NO_UNIT.test(error.stderr) || NO_WHOAMI.test(error.stderr))
      )
        return undefined;
      throw error;
    }
  }

  async #socketServices(
    sockets: readonly InstalledUnit<UnitName, C>[],
    options?: CancelOptions,
  ): Promise<readonly ListLine[]> {
    const services = await Promise.all(
      sockets.map((unit) => unit.socketServices(options)),
    );
    return services.flat();
  }

  /** The services that one of these units has in `Requisite=` and that take a start by hand. It asks the units, because systemd forgets one that is down and that nothing names, and then its service does not name it either. */
  async #requisites(
    services: readonly InstalledUnit<UnitName, C>[],
    units: readonly InstalledUnit<UnitName, C>[],
    options?: CancelOptions,
  ) {
    if (services.length === 0) return [];
    const related = await Promise.all(
      units.map(({ name }) => this.#related(name, ['Requisite'], options)),
    );
    const names = related.flat();
    const read = await this.#facts(
      services.filter(({ name }) => names.includes(name)),
      options,
    );
    return read
      .filter(({ facts }) => facts.CanStart === 'yes')
      .map(({ unit }) => unit);
  }

  /** The units that a start of these units stops. */
  async #conflicting(
    units: readonly InstalledUnit<UnitName, C>[],
    options?: CancelOptions,
  ) {
    const names = await Promise.all(
      units.map(({ name }) =>
        this.#related(name, ['Conflicts', 'ConflictedBy'], options),
      ),
    );
    return this.#distinct(names.flat());
  }

  /** The units, and each unit that is down and that a start of one of them starts too, and so on from there. */
  #withPulledIn(
    units: readonly InstalledUnit<UnitName, C>[],
    options?: CancelOptions,
  ) {
    return this.#withReached(
      units,
      PULLED_IN,
      (_, isUp) => !isUp,
      new AskedUnits(this),
      options,
    );
  }

  /**
   * The units, and each other one that a `restart` of them restarts. systemd gives a restart on as `try-restart`, which is no job for a unit that is down, so nothing behind that one is restarted either.
   *
   * systemd 259 queues each name of a call by itself. So a unit that is down now and that the restart of one name starts can run when the next name restarts it: `pulledIn` has those units.
   */
  #withRestarted(
    units: readonly InstalledUnit<UnitName, C>[],
    pulledIn: readonly InstalledUnit<UnitName, C>[],
    options?: CancelOptions,
  ) {
    const startedToo = new Set(pulledIn.map(({ name }) => name));
    return this.#withReached(
      units,
      RESTARTED_WITH,
      (name, isUp) => isUp || startedToo.has(name),
      new AskedUnits(this),
      options,
    );
  }

  /** The units, and each unit on the other side of one of the relations that `isReached` takes, and so on from there. */
  async #withReached(
    units: readonly InstalledUnit<UnitName, C>[],
    relations: readonly UnitRelation[],
    isReached: (name: UnitName, isUp: boolean) => boolean,
    asked: AskedUnits<C>,
    options?: CancelOptions,
  ) {
    const names = new Set(units.map(({ name }) => name));
    // The loop also visits the names that it adds.
    for (const name of names) {
      const related = await asked.unit(name).relatedOver(relations, options);
      const read = await this.#facts(
        asked.distinct(related.filter((other) => !names.has(other))),
        options,
      );
      for (const { unit, facts } of read)
        if (isReached(unit.name, isRunning(facts.ActiveState)))
          names.add(unit.name);
    }
    return this.#distinct([...names]);
  }

  #distinct(names: readonly UnitName[]) {
    return [...new Set(names)].map((name) => this.#unit(name));
  }

  /** The units on the other side of one of the relations of this one. */
  #related(
    name: UnitName,
    relations: readonly UnitRelation[],
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    return this.#unit(name).relatedOver(relations, options);
  }

  /** The units and each unit on the other side of one of the relations, and so on from there. */
  async #withDependents(
    units: readonly { readonly name: UnitName }[],
    relations: readonly UnitRelation[],
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    const names = new Set(units.map(({ name }) => name));
    // The loop also visits the names that it adds.
    for (const name of names)
      for (const dependent of await this.#related(name, relations, options))
        names.add(dependent);
    return [...names];
  }

  /** What a stop of the units of these lines takes down beside the units that the call stops itself, and a start brings back. */
  async #takenDown(
    stops: readonly ListLine[],
    stopped: readonly InstalledUnit<UnitName, C>[],
    options?: CancelOptions,
  ) {
    const lines = await Promise.all(
      stops.map(async ({ cause, unit }) => {
        const dependents = await this.#withDependents(
          [this.#unit(unit)],
          STARTED_AGAIN,
          options,
        );
        const read = await this.#facts(
          dependents
            .filter((name) => !stopped.some((other) => other.name === name))
            .map((name) => this.#unit(name)),
          options,
        );
        return read
          .filter(
            ({ facts }) =>
              isRunning(facts.ActiveState) && facts.CanStart === 'yes',
          )
          .map(({ unit: { name }, facts }) => ({ cause, unit: name, facts }));
      }),
    );
    return lines.flat();
  }

  /**
   * Starts the units of the call, and those outside it that systemd can start. A stop can end one outside the call for good, such as one of `systemd-run`, and nothing can start that one.
   *
   * With a name that is gone, systemd 263 starts none of the names, and 259 starts the others. There a second start would run a oneshot service again, so this looks before the first one. A unit can go after that look too: then the start exits with 5, and one more look tells it from a unit of the call that is gone.
   */
  async #startThere(
    {
      own,
      outside,
      caller,
    }: {
      readonly own: readonly InstalledUnit<UnitName, C>[];
      readonly outside: readonly InstalledUnit<UnitName, C>[];
      readonly caller: UnitName | undefined;
    },
    options?: CancelOptions,
  ): Promise<void> {
    const stopping = new Set<UnitName>();
    let names = await this.#startOrder({ own, outside, stopping }, options);
    for (;;) {
      try {
        await this.#runJobs('start', names, caller, options);
        return;
      } catch (error) {
        if (!(error instanceof ProgramFailedError) || error.exitCode !== 5)
          throw error;
        const left = await this.#startOrder(
          {
            own,
            outside: outside.filter(({ name }) => names.includes(name)),
            stopping,
          },
          options,
        );
        if (left.length === names.length) throw error;
        names = left;
      }
    }
  }

  /** The units of `own`, and those of `outside` that a start of all of them can start, in the order for one `start` or `restart`. */
  async #startOrder(
    {
      own,
      outside,
      stopping,
    }: {
      readonly own: readonly InstalledUnit<UnitName, C>[];
      readonly outside: readonly InstalledUnit<UnitName, C>[];
      /** The units that a stop before that verb takes down, or the verb itself. */
      readonly stopping: ReadonlySet<UnitName>;
    },
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    const asked = new AskedUnits<C>(this);
    await asked.ask(
      [...own, ...outside].map(({ name }) => name),
      [...REQUIRED, 'Requisite'],
      () => true,
      options,
    );
    const read = async (
      units: readonly InstalledUnit<UnitName, C>[],
      isOfCall: boolean,
    ) =>
      Promise.all(
        units.map(async ({ name }) => ({
          name,
          isOfCall,
          ...(await this.#needed(name, stopping, asked, options)),
        })),
      );
    const units = [...(await read(own, true)), ...(await read(outside, false))];
    const there = units.filter(({ isOfCall, isGone }) => isOfCall || !isGone);
    // `inStartOrder()` moves a unit only for a `Requisite=` unit that is down or
    // for a socket. On systemd 259 the order of units with `Requires=` matters too,
    // and it stays as it came (zukhruf #11086).
    const isInOrder = there.every(
      (unit, index) =>
        unit.requisites.size === 0 &&
        (!isSocket(unit) || there.slice(0, index).every(isSocket)),
    );
    if (isInOrder) return there.map(({ name }) => name);
    const isDown = (name: UnitName, isUp: boolean) =>
      !isUp || stopping.has(name);
    await asked.ask(
      there.map(({ name }) => name),
      PULLED_IN,
      (name, { ActiveState }) => isDown(name, isRunning(ActiveState)),
      options,
    );
    return inStartOrder(
      await Promise.all(
        there.map(async (unit) => {
          const started = await this.#withReached(
            [asked.unit(unit.name)],
            PULLED_IN,
            isDown,
            asked,
            options,
          );
          const services = isSocket(unit)
            ? await asked.unit(unit.name).socketServices(options)
            : [];
          return {
            ...unit,
            started: new Set(started.map(({ name }) => name)),
            startsBefore: new Set(services.map(({ unit: name }) => name)),
          };
        }),
      ),
    );
  }

  /**
   * What systemd needs to start the unit.
   *
   * `Requisite=` only asks whether the other unit runs, so what that one needs itself counts only while it is down: then it has to start with this one. A start does not ask for the `Requisite=` units of another unit that runs already.
   */
  async #needed(
    unit: UnitName,
    stopping: ReadonlySet<UnitName>,
    asked: AskedUnits<C>,
    options?: CancelOptions,
  ): Promise<NeededUnits> {
    const isDown = (name: UnitName, { ActiveState }: InstallFacts) =>
      !isRunning(ActiveState) || stopping.has(name);
    const needed: InstallFacts[] = [];
    const down = new Set<UnitName>();
    const names = new Set([unit]);
    // The loop also visits the names that it adds.
    for (const name of names) {
      const found = asked.unit(name);
      const facts = await found.installFacts(options);
      needed.push(facts);
      for (const other of await found.relatedOver(REQUIRED, options))
        names.add(other);
      const isStarted = name === unit || isDown(name, facts);
      const requisites = await found.relatedOver(['Requisite'], options);
      for (const other of await this.#facts(
        asked.distinct(requisites),
        options,
      ))
        if (isStarted && isDown(other.unit.name, other.facts)) {
          names.add(other.unit.name);
          down.add(other.unit.name);
        } else needed.push(other.facts);
    }
    return {
      isGone: needed.some(({ LoadState }) => LoadState === 'not-found'),
      requisites: down,
    };
  }

  /** The units of these names that systemd has in memory and that have no file. */
  async #orphans(names: readonly UnitFileName[], options?: CancelOptions) {
    const candidates = [
      ...names.filter((name) => !isTemplate(name)),
      ...(await this.#loadedInstances(names, options)),
    ];
    const read = await this.#facts(
      candidates.map((name) => this.#unit(name)),
      options,
    );
    return read
      .filter(({ facts }) => facts.LoadState === 'not-found')
      .map(({ unit }) => unit);
  }

  /** The names that have no unit file in the folder of these options. */
  async #without(
    names: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<readonly UnitFileName[]> {
    const directory = await this.#directory(options);
    return directory.without(names);
  }

  #unit<N extends UnitName>(name: N) {
    return new InstalledUnit<N, C>(this, name);
  }

  #facts<N extends UnitName>(
    units: readonly InstalledUnit<N, C>[],
    options?: CancelOptions,
  ) {
    return Promise.all(
      units.map(async (unit) => ({
        unit,
        facts: await unit.installFacts(options),
      })),
    );
  }

  /** Runs a verb once for all names, and not at all for none. */
  async #run(
    verb: string,
    names: readonly string[],
    options?: CancelOptions,
    flags: readonly string[] = [],
  ): Promise<void> {
    if (names.length > 0)
      await this.systemctl([verb, ...flags, '--', ...names], options);
  }

  /**
   * Runs a verb that ends when its jobs end. While the unit of this process starts, stops or reloads, a job that waits for it can wait for ever, because that unit can wait for this process. systemd does not say whether it does. The relations of the units do not foretell the wait, so this looks at the queue of systemd while the verb runs, and rejects.
   *
   * It cancels no job: systemd has one job for a unit, so that would also cancel what somebody else asked for, such as the boot.
   */
  async #runJobs(
    verb: 'stop' | 'restart' | 'start',
    names: readonly UnitName[],
    caller: UnitName | undefined,
    options?: CancelOptions,
    flags: readonly string[] = [],
  ): Promise<void> {
    if (caller === undefined || names.length === 0)
      return this.#run(verb, names, options, flags);
    const jobs = new Jobs(this);
    await ErrGroup.run(
      { limit: Infinity, signal: options?.signal },
      async (group) => {
        await group.go(async (signal) => {
          await this.#run(verb, names, { signal }, flags);
          group.stop();
        });
        await group.go(async (signal) => {
          for (;;) {
            // First the wait, so a verb that ends soon costs no look.
            await delay(QUEUE_LOOK_MS, { clock: this.#clock, signal });
            if (isAwaited(caller, names, await jobs.order({ signal })))
              throw new CallerUnitError(caller, 'in the queue');
          }
        });
      },
    );
  }

  /**
   * Learns before the first stop whether the unit of the caller, while it has a job, is one that these units wait for. A `start` of a unit that is active changes nothing about it, but its job waits as the one after the stop would.
   *
   * With `ignore-requirements`, systemd starts nothing that the unit requires and only keeps the order (systemctl(1)). It also stops nothing that conflicts with the unit: `TRANSACTION_IGNORE_REQUIREMENTS` in transaction.c of systemd, read, not run. A unit that is active has what it needs, and without the mode an ended oneshot service that it requires would run again. A real start needs both, so it has no such mode. The price: a wait that comes only over a unit that one of these pulls in is found after the stop.
   *
   * After a rejection, the job of the trial stays in the queue. So until the same call comes again, that job can start a unit that ended meanwhile, without what it requires. Nothing cancels the job: systemd has one job for a unit, and it can be somebody else's.
   */
  async #tryStart(
    units: readonly InstalledUnit<UnitName, C>[],
    caller: UnitName,
    options?: CancelOptions,
  ): Promise<void> {
    const { Job } = await this.#unit(caller).show(['Job'], options);
    if (Job === '') return;
    const read = await this.#facts(units, options);
    await this.#runJobs(
      'start',
      read
        .filter(
          ({ facts: { ActiveState, CanStart } }) =>
            ActiveState === 'active' && CanStart === 'yes',
        )
        .map(({ unit }) => unit.name),
      caller,
      options,
      ['--job-mode=ignore-requirements'],
    );
  }

  /** `disable` of a template also takes the symlinks of an instance that has a file of its own, so that one gets them back. */
  async #disable(
    names: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<void> {
    if (names.length === 0) return;
    const directory = await this.#directory(options);
    const own: UnitFileName[] = [];
    for (const template of names.filter(isTemplate))
      for (const name of await directory.linkedInstances(template))
        if (!names.includes(name) && (await this.#hasOwnFile(name, options)))
          own.push(name);
    await this.#run('disable', names, options, runtimeFlags(options));
    await this.#run('enable', own, options, runtimeFlags(options));
  }

  async #hasOwnFile(
    instance: UnitName,
    options?: CancelOptions,
  ): Promise<boolean> {
    const { FragmentPath } = await this.#unit(instance).show(
      ['FragmentPath'],
      options,
    );
    return posix.basename(FragmentPath) === instance;
  }

  /** The instances that a symlink enables and that have no file of their own. `list-unit-files` lists only the template. */
  async #enabledInstances(
    directory: UnitDirectory,
    template: UnitFileName,
    options?: CancelOptions,
  ): Promise<readonly UnitFileName[]> {
    const instances: UnitFileName[] = [];
    for (const name of await directory.linkedInstances(template))
      if (!(await this.#hasOwnFile(name, options))) instances.push(name);
    return instances;
  }

  /** The units of these files. A template stands for its instances in memory that have no file of their own. */
  async #startedFrom(names: readonly UnitFileName[], options?: CancelOptions) {
    const units: InstalledUnit<UnitName, C>[] = names
      .filter((name) => !isTemplate(name))
      .map((name) => this.#unit(name));
    for (const name of await this.#loadedInstances(names, options))
      if (!(await this.#hasOwnFile(name, options)))
        units.push(this.#unit(name));
    return units;
  }

  /** The instances in memory of each template of the names. */
  async #loadedInstances(
    names: readonly UnitFileName[],
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    const [first, ...rest] = names
      .filter(isTemplate)
      .map((name) => name.replace('@.', '@*.'));
    if (first === undefined) return [];
    const units = await this.units({ patterns: [first, ...rest] }, options);
    return units.map(({ name }) => name);
  }

  /** The instances of these templates that a list names and that have no file of their own. systemd has one that is down in memory no more. */
  async #listedInstances(
    held: HeldManager,
    templates: readonly UnitFileName[],
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    const lines = [
      ...(await held.listed('stop-list')),
      ...(await held.listed('start-list')),
    ];
    const instances: UnitName[] = [];
    for (const { unit } of lines) {
      const template = unit.replace(/@.*(?=\.)/, '@');
      if (
        templates.some((name) => name === template) &&
        !(await this.#hasOwnFile(unit, options))
      )
        instances.push(unit);
    }
    return instances;
  }

  /** Stops the units that run and can stop, in one call, and says whether there was one. It asks twice: `OnSuccess=` and `Upholds=` can start one of them again. */
  async #stopRunning(
    units: readonly InstalledUnit<UnitName, C>[],
    caller: UnitName | undefined,
    options?: CancelOptions,
  ): Promise<boolean> {
    let didStop = false;
    for (let round = 0; round < 2; round++) {
      const running = await this.#stoppable(units, options);
      if (running.length === 0) return didStop;
      didStop = true;
      try {
        await this.#runJobs(
          'stop',
          running.map(({ name }) => name),
          caller,
          options,
        );
      } catch (error) {
        // "not loaded": one of them ended and was unloaded since the question.
        if (!(error instanceof ProgramFailedError) || error.exitCode !== 5)
          throw error;
      }
    }
    return didStop;
  }

  /** The units that run and can stop. */
  async #stoppable(
    units: readonly InstalledUnit<UnitName, C>[],
    options?: CancelOptions,
  ) {
    const facts = await this.#facts(units, options);
    return facts
      .filter(({ facts: found }) => isStoppable(found))
      .map(({ unit }) => unit);
  }

  /** Looks again after the files are gone. A unit that refused a stop has lost its `RefuseManualStop=`, and one that another call left behind has no file. */
  async #endOrphans(
    {
      names,
      removed,
      caller,
    }: {
      readonly names: readonly UnitFileName[];
      readonly removed: readonly InstalledUnit<UnitName, C>[];
      readonly caller: UnitName | undefined;
    },
    options?: RuntimeOptions,
  ): Promise<void> {
    const directory = await this.#directory(options);
    const candidates = new Set<UnitName>([
      ...removed.map(({ name }) => name),
      ...names.filter((name) => !isTemplate(name)),
      ...(await this.#loadedInstances(names, options)),
    ]);
    for (const template of names.filter(isTemplate))
      for (const name of await directory.linkedInstances(template))
        candidates.add(name);
    const read = await this.#facts(
      [...candidates].map((name) => this.#unit(name)),
      options,
    );
    const orphans = read
      .filter(({ facts }) => facts.LoadState === 'not-found')
      .map(({ unit }) => unit.name);
    const ended = new Set([...removed.map(({ name }) => name), ...orphans]);
    await this.#stopRunning(
      [...ended].map((name) => this.#unit(name)),
      caller,
      options,
    );
    try {
      await this.#run('disable', orphans, options, [
        ...runtimeFlags(options),
        '--no-reload',
      ]);
    } catch (error) {
      // systemctl says this when no name of the call has a symlink.
      if (
        !(error instanceof ProgramFailedError) ||
        !error.stderr.includes('does not exist')
      )
        throw error;
    }
    await this.#clearFailures(orphans, options);
  }

  /** `clean` exits with 1 when there is nothing to do, so it asks first. It refuses a unit that failed. */
  async #forget(
    unit: InstalledUnit<UnitName, C>,
    options?: CancelOptions,
  ): Promise<void> {
    const { ActiveState } = await unit.show(['ActiveState'], options);
    if (ActiveState === 'failed') await unit.resetFailed(options);
    if (!isTimerName(unit.name)) return;
    const { CanClean } = await unit.show(['CanClean'], options);
    if (CanClean.split(' ').includes('state'))
      await new Timer(this, unit.name).cleanState(options);
  }

  /** Clears each unit of its failure and of the count of its starts. */
  async #clearFailures(
    names: readonly UnitName[],
    options?: CancelOptions,
  ): Promise<void> {
    try {
      await this.#run('reset-failed', names, options);
    } catch (error) {
      // It clears the others. One that is not in memory has nothing to clear.
      if (
        !(error instanceof ProgramFailedError) ||
        !error.stderr.includes('not loaded')
      )
        throw error;
    }
  }
}

const LOCK_POLL_MS = 50;

const QUEUE_LOOK_MS = 250;

/** What a manager says of a process that is in none of its units (dbus-manager.c). systemctl 254 and 255 write words before it. The exit code cannot tell: it is 1 for other failures too. */
const IN_NO_UNIT = /PID \d+ does not belong to any loaded unit\.$/m;

/** What a systemctl older than 254 says (verbs.c), and with `operation` one older than 246. */
const NO_WHOAMI = /^Unknown (?:command verb|operation) whoami\.$/m;

/** The relations over which systemd gives a stop on, and with a restart brings the unit back: `UNIT_ATOM_PROPAGATE_STOP` in unit-dependency-atom.c. */
const STARTED_AGAIN = [
  'RequiredBy',
  'BoundBy',
  'ConsistsOf',
] as const satisfies readonly UnitRelation[];

/** The relations over which a `restart` restarts a unit that runs, also one that refuses a start by hand. After a stop, a unit with `Requisite=` starts only while the other one runs, and the service of a socket waits for a client. */
const RESTARTED_WITH = [
  ...STARTED_AGAIN,
  'RequisiteOf',
] as const satisfies readonly UnitRelation[];

/** A unit of `PropagatesStopTo` gets a stop and no restart, also when the other one restarts. */
const STOPPED_WITH = [
  ...RESTARTED_WITH,
  'PropagatesStopTo',
] as const satisfies readonly UnitRelation[];

/** The relations over which a start of a unit starts another one: `UNIT_ATOM_PULL_IN_START` and `UNIT_ATOM_PULL_IN_START_IGNORED` in unit-dependency-atom.c. */
const PULLED_IN = [
  'Requires',
  'BindsTo',
  'Wants',
  'Upholds',
] as const satisfies readonly UnitRelation[];

/** The relations over which a start of a unit starts another one too, and fails when that one is gone: `UNIT_ATOM_PULL_IN_START` in unit-dependency-atom.c. */
const REQUIRED = [
  'Requires',
  'BindsTo',
] as const satisfies readonly UnitRelation[];

/** What systemd needs beside a unit to start it. */
interface NeededUnits {
  /** Whether the unit, or one without which systemd does not start it, is not there. */
  readonly isGone: boolean;
  /** The units of `Requisite=` that are down. systemd starts none of them for this one. */
  readonly requisites: ReadonlySet<UnitName>;
}

interface StartingUnit extends NeededUnits {
  readonly name: UnitName;
  readonly isOfCall: boolean;
  /** The unit, and each one that is down and that its start starts too. */
  readonly started: ReadonlySet<UnitName>;
  /** The units that have to be down when this one starts: the services of a socket. */
  readonly startsBefore: ReadonlySet<UnitName>;
}

/** What an install knows of its files before it asks systemd. */
interface InstallInput {
  readonly texts: ReadonlyMap<UnitFileName, string>;
  /** The files in the folder. undefined: there is none. */
  readonly old: ReadonlyMap<UnitFileName, Buffer | undefined>;
  readonly unfinished: ReadonlySet<string>;
}

const INSTALL_PROPERTIES = [
  'LoadState',
  'ActiveState',
  'UnitFileState',
  'FragmentPath',
  'CanStart',
  'CanStop',
  'NeedDaemonReload',
  'Job',
  'Transient',
  // Properties of a service, and one of a socket. systemctl prints no line of
  // them for another unit.
  'Type',
  'RemainAfterExit',
  'Accept',
] as const;

type InstallFacts = Readonly<
  Record<(typeof INSTALL_PROPERTIES)[number], string>
>;

class InstalledUnit<N extends UnitName, C extends Connection> extends Unit<
  N,
  C
> {
  installFacts(options?: CancelOptions): Promise<InstallFacts> {
    return this.properties(INSTALL_PROPERTIES, options, []);
  }

  /** The units on the other side of one of the relations. */
  async relatedOver(
    relations: readonly UnitRelation[],
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    const names = await Promise.all(
      relations.map((relation) => this.related(relation, options)),
    );
    return names.flat();
  }

  /** For a socket: the services that have to be down when it starts. With `Accept=yes`, systemd names the instance of each open connection, and starts the socket beside them. */
  async socketServices(options?: CancelOptions): Promise<readonly ListLine[]> {
    const { Accept } = await this.installFacts(options);
    if (Accept === 'yes') return [];
    const services = await this.related('Triggers', options);
    return services.map((unit) => ({ cause: this.name, unit }));
  }
}

/** A unit that keeps each answer of systemd. Two questions at the same time are two questions: `AskedUnits.ask()` comes first. */
class AskedUnit<C extends Connection> extends InstalledUnit<UnitName, C> {
  readonly #facts: Map<UnitName, InstallFacts>;
  readonly #related = new Map<UnitRelation, readonly UnitName[]>();

  constructor(
    manager: Manager<C>,
    name: UnitName,
    facts: Map<UnitName, InstallFacts>,
  ) {
    super(manager, name);
    this.#facts = facts;
  }

  override async installFacts(options?: CancelOptions): Promise<InstallFacts> {
    const facts =
      this.#facts.get(this.name) ?? (await super.installFacts(options));
    this.#facts.set(this.name, facts);
    return facts;
  }

  override async related(
    relation: UnitRelation,
    options?: CancelOptions,
  ): Promise<readonly UnitName[]> {
    const names =
      this.#related.get(relation) ?? (await super.related(relation, options));
    this.#related.set(relation, names);
    return names;
  }
}

/** The units of one look at systemd. Two chains can share most of their units, so without this the questions grow with the square of a chain. A later look needs a new one, because the answers get old. */
class AskedUnits<C extends Connection> {
  readonly #manager: Manager<C>;
  readonly #units = new Map<UnitName, AskedUnit<C>>();
  readonly #facts = new Map<UnitName, InstallFacts>();

  constructor(manager: Manager<C>) {
    this.#manager = manager;
  }

  unit(name: UnitName): AskedUnit<C> {
    const unit =
      this.#units.get(name) ??
      new AskedUnit<C>(this.#manager, name, this.#facts);
    this.#units.set(name, unit);
    return unit;
  }

  distinct(names: readonly UnitName[]): readonly AskedUnit<C>[] {
    return [...new Set(names)].map((name) => this.unit(name));
  }

  /** Asks about the units, and about each one behind them over the relations, as far as `isFollowed` says. It goes level by level and asks about a whole level at once, so it is quick and asks nothing twice. */
  async ask(
    names: readonly UnitName[],
    relations: readonly UnitRelation[],
    isFollowed: (name: UnitName, facts: InstallFacts) => boolean,
    options?: CancelOptions,
  ): Promise<void> {
    const reached = new Set<UnitName>();
    let level = this.distinct(names);
    while (level.length > 0) {
      for (const { name } of level) reached.add(name);
      const behind = await Promise.all(
        level.map(async (unit) =>
          isFollowed(unit.name, await unit.installFacts(options))
            ? unit.relatedOver(relations, options)
            : [],
        ),
      );
      level = this.distinct(behind.flat().filter((name) => !reached.has(name)));
    }
  }
}

/**
 * What an install does for one unit of the call.
 * `settled`: only the `enable`. The bytes are the same, the unit is enabled and on no list of unfinished units, and it is active or a oneshot service that has run. Also a unit that has no [Install] section, had none and is not on that list: its bytes can differ.
 * `down`: a start. The same as the first case of `settled`, but the unit is not active and has not run.
 * `unsettled`: everything. The bytes differ, a call that began to change the unit did not finish, the unit is not enabled, or it is a socket that takes a restart and is down while its service runs.
 * `dropped`: a stop. The unit lost its [Install] section, so nothing starts it now and nothing would stop it.
 */
type InstallNeed = 'settled' | 'down' | 'unsettled' | 'dropped';

/** What an install found about one unit before its first change. */
interface FoundUnit {
  /** What the manager had loaded, which can be an older file. */
  readonly before: Pick<InstallFacts, 'ActiveState'>;
  /** Those of the file that is there. */
  readonly facts: InstallFacts;
  /** Whether that file has an [Install] section. */
  readonly hadInstall: boolean;
  /** Whether the new file has one. */
  readonly hasInstall: boolean;
  readonly isChanged: boolean;
  /** Whether the list of the unfinished units has it. */
  readonly isUnfinished: boolean;
  /** Whether it is a socket that systemd starts only after a stop of its service. */
  readonly isBlocked: boolean;
}

/** One unit of an install, as it was when the call began. */
class UnitPlan<C extends Connection> {
  readonly name: UnitFileName;
  readonly unit: InstalledUnit<UnitFileName, C>;
  readonly need: InstallNeed;
  readonly hasInstall: boolean;
  readonly #found: FoundUnit;

  constructor(
    unit: InstalledUnit<UnitFileName, C>,
    found: FoundUnit,
    options?: RuntimeOptions,
  ) {
    this.name = unit.name;
    this.unit = unit;
    this.hasInstall = found.hasInstall;
    this.#found = found;
    this.need = this.#decide(options);
  }

  /** An enabled unit whose bytes stay started from them, because an install enables last. `indirect` and `static` say that `enable` had no symlink to make, so there only the list of the unfinished units can tell. That list wins over each word of systemd: other tools and an `Also=` enable a unit too. */
  #decide(options?: RuntimeOptions): InstallNeed {
    const {
      facts,
      hadInstall,
      hasInstall,
      isBlocked,
      isChanged,
      isUnfinished,
    } = this.#found;
    const { ActiveState, RemainAfterExit, Type, UnitFileState } = facts;
    if (!hasInstall) return hadInstall || isUnfinished ? 'dropped' : 'settled';
    const isEnabled =
      ['enabled', 'indirect', 'static'].includes(UnitFileState) ||
      (options?.runtime === true && UnitFileState === 'enabled-runtime');
    if (isChanged || isUnfinished || !isEnabled) return 'unsettled';
    // The unit is enabled after its start, so a oneshot service has run. One with
    // RemainAfterExit=yes is active after that, until something stops it.
    const hasRun =
      Type === 'oneshot' &&
      RemainAfterExit === 'no' &&
      ActiveState === 'inactive';
    if (ActiveState === 'active' || hasRun) return 'settled';
    // Its service stops for it. So the lists have to know both, as for a socket
    // whose file changed.
    return isBlocked && !this.refusesRestart() ? 'unsettled' : 'down';
  }

  ranBefore(): boolean {
    return isRunning(this.#found.before.ActiveState);
  }

  /** Whether `disable` can have symlinks to remove that the old [Install] section made. It rejects for a generated unit. */
  hasOldLinks(): boolean {
    return (
      this.#found.hadInstall &&
      ['enabled', 'enabled-runtime', 'indirect'].includes(
        this.#found.facts.UnitFileState,
      )
    );
  }

  /** A reload gives a slice its new limits, and a restart would restart each service in it. A start of a target that is active starts its new `Wants=`. */
  canRestart(): boolean {
    return (
      this.need === 'unsettled' &&
      !this.name.endsWith('.slice') &&
      !this.name.endsWith('.target')
    );
  }

  /** Whether the file that is there says that systemd takes no `restart` of the unit. The new file can say something else. A unit that is new has `CanStart=no` too, and no file that says so. */
  refusesRestart(): boolean {
    const { CanStart, CanStop, LoadState } = this.#found.facts;
    return LoadState === 'loaded' && (CanStart === 'no' || CanStop === 'no');
  }

  /** Whether the unit gets a `restart`, and not a `start`. One that refuses a stop goes on: only the command that runs is of its old file, and each later one comes from the new file (`service_deserialize_exec_command()` in service.c of systemd: read, not run). */
  isRestarted({ CanStop }: InstallFacts): boolean {
    return this.canRestart() && CanStop === 'yes';
  }
}

/** Whether a job of one of the units waits for the job of `caller`, itself or over other jobs. */
function isAwaited(
  caller: UnitName,
  units: readonly UnitName[],
  queue: readonly OrderedJob[],
): boolean {
  const jobs = new Map(queue.map((job) => [job.id, job]));
  const reached = new Set(
    queue.filter(({ unit }) => unit !== caller && units.includes(unit)),
  );
  // The loop also visits the jobs that it adds.
  for (const { state, waitsFor } of reached) {
    if (state === 'running') continue;
    if (waitsFor.some(({ unit }) => unit === caller)) return true;
    for (const { id } of waitsFor) {
      const job = jobs.get(id);
      if (job !== undefined) reached.add(job);
    }
  }
  return false;
}

/**
 * The names for one `start` or `restart`, without each unit outside the call whose `Requisite=` unit is down and does not start with them: systemd would fail that one. A unit that it leaves out starts nothing, so it looks again.
 *
 * systemd 259 queues each name by itself, so there a `Requisite=` unit has to be in the queue before the units that name it, and a socket before its service. So only what a unit waits for goes before it, and the rest keeps its order. systemd 263 takes any order.
 *
 * systemd refuses a socket whose service is active, so nothing that starts that service goes before the socket, also when only that service starts the `Requisite=` unit of the socket. Then the socket starts without `After=` for that unit, and with it systemd 259 fails the socket in each order.
 */
function inStartOrder(units: readonly StartingUnit[]): readonly UnitName[] {
  const startedBy = (some: readonly StartingUnit[]) =>
    new Set(some.flatMap(({ started }) => [...started]));
  let left = units;
  for (;;) {
    const all = startedBy(left);
    const able = left.filter(
      ({ isOfCall, requisites }) => isOfCall || requisites.isSubsetOf(all),
    );
    if (able.length === left.length) break;
    left = able;
  }
  const ordered: StartingUnit[] = [];
  for (;;) {
    const [first] = left;
    if (first === undefined) return ordered.map(({ name }) => name);
    const socketsBefore = (unit: StartingUnit) =>
      left.filter(
        (other) =>
          other !== unit && !other.startsBefore.isDisjointFrom(unit.started),
      );
    const awaited = new Set([first]);
    // The loop also visits the units that it adds.
    for (const waiting of awaited) {
      for (const socket of socketsBefore(waiting)) awaited.add(socket);
      for (const name of waiting.requisites) {
        const itself = left.filter((unit) => unit.name === name);
        const starters = left.filter(({ started }) => started.has(name));
        for (const unit of itself.length > 0 ? itself : starters)
          awaited.add(unit);
      }
    }
    const free = [...awaited].filter(
      (unit) => socketsBefore(unit).length === 0,
    );
    // Two units can name each other. A unit of the call can name one that
    // nothing starts, and systemd gives the reason. None is free when each of
    // two sockets starts the service of the other one.
    const next =
      free.find(({ requisites, started }) =>
        requisites.isSubsetOf(startedBy(ordered).union(started)),
      ) ??
      free[0] ??
      first;
    ordered.push(next);
    left = left.filter((unit) => unit !== next);
  }
}

function isRunning(activeState: string): boolean {
  return activeState !== 'inactive' && activeState !== 'failed';
}

/** Whether the unit runs and can stop. systemd 263 stops none of the names of a call when one of them refuses a stop. */
function isStoppable({ ActiveState, CanStop }: InstallFacts): boolean {
  return isRunning(ActiveState) && CanStop === 'yes';
}

/** Whether a unit of `start-list` has to start again. Also one that still stops, or that is `active` while its stop waits in the queue, as just after a kill: the start takes the place of that stop. One that is gone has nothing to start, and one that refuses a start would let each later install fail. */
function isLeftDown({ ActiveState, CanStart, Job }: InstallFacts): boolean {
  return (
    CanStart === 'yes' &&
    (!isRunning(ActiveState) || ActiveState === 'deactivating' || Job !== '')
  );
}

function isSocket({ name }: { readonly name: UnitName }): boolean {
  return name.endsWith('.socket');
}

/** The lines that these units are the `cause` of. A list also has those of other calls that did not finish. */
function causedBy(
  lines: readonly ListLine[],
  causes: readonly UnitName[],
): readonly ListLine[] {
  return lines.filter(({ cause }) => causes.includes(cause));
}

/** Rejects when the manager loaded another file for the unit than the one in the folder: one that came after the look at the folders before it, as a generator makes one at the reload. systemd prints the path as its UnitPath has this folder, with each `..`, and the name, also when either is a symlink. A mask and a missing unit have errors of their own. */
function checkLoaded(
  directory: UnitDirectory,
  name: UnitFileName,
  { LoadState, FragmentPath }: InstallFacts,
): void {
  if (
    LoadState !== 'masked' &&
    // [unprintable] is no absolute path, so it counts as no file. It needs a unit folder with a newline in its path.
    isAbsolutePath(FragmentPath) &&
    posix.normalize(FragmentPath) !== directory.at(name)
  )
    throw new UnitShadowedError(name, FragmentPath);
}

/** The text of the unit file that the manager loaded, such as one of the vendor. '' for none. */
async function loadedText({ FragmentPath }: InstallFacts): Promise<string> {
  const name = posix.basename(FragmentPath);
  if (!isAbsolutePath(FragmentPath) || !isUnitFileName(name)) return '';
  const directory = new UnitDirectory(posix.dirname(FragmentPath));
  return (await directory.bytes(name))?.toString() ?? '';
}

function isTimerName(name: UnitName): name is TimerName {
  return name.endsWith('.timer');
}

/**
 * What the calls of this package keep about one manager: the lock, and the lists of a call that did not finish.
 * Its mode lets only the owner of the manager in, from its creation: with the right to read the lock file, any user could hold it, and each call would wait for ever.
 */
class StateDirectory extends WrittenDirectory<StateFile> {
  async make(): Promise<void> {
    // A root with no /run gets one that every user can enter.
    await makeFolder(posix.dirname(this.at()));
    await permitted(mkdir(this.at(), { recursive: true, mode: 0o700 }));
  }

  /** `mkdir` takes a folder that is there as it is. In one that another user can enter or change, that user could hold the lock. */
  async checkPrivate(): Promise<void> {
    const found = await permitted(lstat(this.at()));
    if (
      !found.isDirectory() ||
      found.uid !== process.geteuid?.() ||
      (found.mode & 0o077) !== 0
    )
      throw new PermissionDeniedError(
        new Error(
          `${this.at()} has to be a folder of this user that no other user can enter`,
        ),
      );
  }
}

/** The lock of one manager, held until the disposal, and the lists that only its holder reads and changes. The kernel frees the lock when the process dies, and nothing deletes its file: a second process could then lock another one. */
class HeldManager implements Disposable {
  readonly #state: StateDirectory;
  readonly #lock: Disposable;
  readonly #clock: Clock;

  constructor(state: StateDirectory, lock: Disposable, clock: Clock) {
    this.#state = state;
    this.#lock = lock;
    this.#clock = clock;
  }

  unfinished(): Promise<ReadonlySet<string>> {
    return this.#lines('unfinished');
  }

  /** The lines of a list whose `cause` is unfinished. A kill can leave another one, which says nothing. */
  async listed(list: ListName): Promise<readonly ListLine[]> {
    const unfinished = await this.unfinished();
    return Array.from(await this.#lines(list), (line) => {
      const [cause = '', unit = ''] = line.split(' ');
      return { cause, unit };
    }).filter(
      (line): line is ListLine =>
        unfinished.has(line.cause) &&
        isUnitName(line.cause) &&
        isUnitName(line.unit),
    );
  }

  /** The names come last: they would give a meaning again to a line that a kill left in one of the other lists. */
  async begin(
    names: readonly UnitFileName[],
    services: readonly ListLine[],
  ): Promise<void> {
    await this.#writeList('stop-list', [
      ...(await this.listed('stop-list')),
      ...services,
    ]);
    await this.#writeList('start-list', await this.listed('start-list'));
    await this.#write(
      'unfinished',
      (await this.unfinished()).union(new Set(names)),
    );
  }

  /** Each `cause` is unfinished already, so the lines count from here. */
  async startAgain(takenDown: readonly ListLine[]): Promise<void> {
    await this.#writeList('start-list', [
      ...(await this.listed('start-list')),
      ...takenDown,
    ]);
  }

  /** Takes units that an install stopped on purpose off `start-list`, also when their `cause` is unfinished. Their lines of `stop-list` stay: such a unit is still there, and its socket cannot start while it runs. */
  async stayDown(dropped: readonly UnitName[]): Promise<void> {
    await this.#writeList(
      'start-list',
      (await this.listed('start-list')).filter(
        ({ unit }) => !dropped.includes(unit),
      ),
    );
  }

  /** The names of other calls stay, with their lines. */
  async finish(names: readonly UnitFileName[]): Promise<void> {
    await this.#write(
      'unfinished',
      (await this.unfinished()).difference(new Set(names)),
    );
    await this.#keepLines(() => true);
  }

  /** Takes units that an uninstall ended off the lists, also when their `cause` is unfinished: one that starts under the same name later is another one. */
  forget(ended: readonly UnitName[]): Promise<void> {
    return this.#keepLines(({ unit }) => !ended.includes(unit));
  }

  [Symbol.dispose](): void {
    this.#lock[Symbol.dispose]();
  }

  async #lines(name: StateFile): Promise<ReadonlySet<string>> {
    const bytes = await this.#state.bytes(name);
    return new Set(bytes?.toString().split('\n').filter(Boolean));
  }

  async #keepLines(isKept: (line: ListLine) => boolean): Promise<void> {
    for (const list of ['stop-list', 'start-list'] as const)
      await this.#writeList(list, (await this.listed(list)).filter(isKept));
  }

  #writeList(list: ListName, lines: readonly ListLine[]): Promise<void> {
    return this.#write(
      list,
      new Set(lines.map(({ cause, unit }) => `${cause} ${unit}`)),
    );
  }

  async #write(name: StateFile, lines: ReadonlySet<string>): Promise<void> {
    await this.#state.removeDrafts([name]);
    if (lines.size === 0) return this.#state.remove(name);
    const text = [...lines].join('\n');
    if (!(await this.#state.holds(name, text)))
      await this.#state.write(name, text, this.#clock);
  }
}

/** One file for each kind of action, with a line for each unit, as NixOS keeps its lists in /run/nixos. `unfinished` has the units of the calls. */
type StateFile = 'unfinished' | ListName;

/**
 * `stop-list`: the services that a socket started before a call wrote its new file. After that write, no file and no manager names them.
 * `start-list`: the units that ran and that the stop of a call took down. After that stop, nothing says that they ran. One that somebody stops by hand before the next install starts again too.
 */
type ListName = 'stop-list' | 'start-list';

/** The next install that finishes `cause`, a unit of the call, stops or starts `unit`. NixOS has no `cause`, because it changes the whole system in one run. */
interface ListLine {
  readonly cause: UnitName;
  readonly unit: UnitName;
}
