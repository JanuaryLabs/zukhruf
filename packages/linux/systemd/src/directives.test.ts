import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import {
  type ExecKeys,
  type InstallKeys,
  type KillKeys,
  type Kind,
  type ListenLines,
  type ManagedOOMKeys,
  type MountKeys,
  type PathKeys,
  type ResourceControlKeys,
  SECTIONS,
  type ServiceKeys,
  type SliceKeys,
  type SocketKeys,
  type StandardInputLines,
  type SystemExecKeys,
  type TimerKeys,
  type UnitKeys,
} from './directives.generated.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
  type Machine,
  ROOT,
  UBUNTU,
  startMachine,
} from './testing/machine.ts';

const GENERATED = await readFile(
  join(import.meta.dirname, 'directives.generated.ts'),
  'utf8',
);

/** The module scripts/drift.ts, which no file of this TypeScript project can import. */
const Drift = z.object({
  drift: z.custom<(written: string, generated: string) => string | undefined>(
    (value) => typeof value === 'function',
  ),
  rawItems: z.custom<(source: string) => Set<string>>(
    (value) => typeof value === 'function',
  ),
});

/** The words of a union type of the generated file, as a unit file has them. */
function words(type: string): string[] {
  const union = new RegExp(`^export type ${type} =([^;]+);`, 'm').exec(
    GENERATED,
  )?.[1];
  if (union === undefined)
    throw new Error(`the generated file has no type ${type}`);
  return [
    ...(/\b(?:boolean|true)\b/.test(union) ? ['yes'] : []),
    ...(/\b(?:boolean|false)\b/.test(union) ? ['no'] : []),
    ...Array.from(union.matchAll(/'[^']+'/g), ([word]) => word.slice(1, -1)),
  ];
}

/** Texts that systemd takes for a kind of value, and texts that it ignores or refuses. A kind that verify does not judge has none of the second. */
interface Sample {
  accepts: readonly string[];
  refuses: readonly string[];
}
const sample = (
  accepts: readonly string[],
  refuses: readonly string[],
): Sample => ({ accepts, refuses });
const enumeration = (type: string) => sample(words(type), ['nonsense']);

const SPAN = sample(['5', '100ms', '1h 30min'], ['soon', '5%']);
const LIMIT = sample(['5', '1min', 'infinity'], ['soon', '5%']);
const FLAG = sample(['true', 'false'], ['5', 'maybe']);
const COUNT = sample(['3'], ['3M', 'x']);
const BYTES = sample(['4096', '1M'], ['x', '50%']);
// systemd expands no `%z`, so a text with it is refused where specifiers count, and only there.
const NAME = sample(['x'], ['%z']);
const TEXT = sample(['x%%'], ['%z']);
const PATHS = sample(['/x "/a b%%"'], ['/%z', 'x']);
const RAW_PATH = sample(['/x y%%'], ['/%z', 'x']);

const SAMPLES: Record<Kind, Sample> = {
  bool: FLAG,
  tristate: FLAG,
  private_pids: FLAG,
  private_bpf: FLAG,
  sec: SPAN,
  sec_fix_0: LIMIT,
  sec_def_infinity: SPAN,
  service_timeout: LIMIT,
  service_timeout_abort: SPAN,
  job_timeout_sec: SPAN,
  job_running_timeout_sec: SPAN,
  managed_oom_mem_pressure_duration_sec: sample(
    ['5s', '1min'],
    ['soon', 'infinity', '500ms'],
  ),
  nsec: sample(['5us', '100ns'], ['soon']),
  unsigned: COUNT,
  int: COUNT,
  long: COUNT,
  exec_nice: sample(['-5', '19'], ['20']),
  exec_oom_score_adjust: sample(['-100'], ['1001']),
  exec_io_priority: sample(['4'], ['9']),
  exec_cpu_sched_prio: sample(['1'], ['100']),
  swap_priority: sample(['5'], ['x']),
  exit_status: sample(['3'], ['256']),
  tty_size: COUNT,
  cg_weight: sample(['100'], ['idle', '0']),
  concurrency_max: sample(['3', 'infinity'], ['x']),
  cg_cpu_weight: sample(['100', 'idle'], ['0']),
  mode: sample(['0644'], ['0999', 'rwx']),
  iec_size: BYTES,
  iec_size_long: BYTES,
  memory_limit: sample(['4096', '1M', '50%', 'infinity'], ['x']),
  tasks_max: sample(['5', '50%', 'infinity'], ['x']),
  cpu_quota: sample(['20%', '200%'], ['20']),
  managed_oom_mem_pressure_limit: sample(['50%'], ['200%']),
  exec_quota: sample(['5%', '1G'], ['x']),
  signal: sample(
    [...words('SignalName'), '9', 'RTMIN+3', 'RTMAX-3'],
    // Node.js has these names, and systemd does not.
    ['SIGIOT', 'SIGPOLL', 'SIGBREAK', 'SIGLOST', 'SIGINFO', 'SIGUNUSED'],
  ),
  unit_string_printf: TEXT,
  unit_description: TEXT,
  reboot_parameter: TEXT,
  mount_node: TEXT,
  fdname: NAME,
  bus_name: sample(['a.b'], ['%z', 'a']),
  user_group_compat: sample(['root', '1000'], ['%z']),
  user_group_strv_compat: sample(['root 1000'], ['%z']),
  string: sample(['%z'], []),
  delegate_subgroup: sample(['x', '%z'], ['a/b']),
  personality: sample(['x86-64', 'x86'], ['nonsense']),
  exec_root_hash: sample(['/x', '/%z'], ['x']),
  exec_root_hash_sig: sample(['/x', '/%z'], ['x']),
  image_policy: sample(['*', 'root=signed'], []),
  bind_network_interface: sample(['eth0'], ['%z']),
  socket_bindtodevice: sample(['eth0'], ['%z']),
  log_namespace: NAME,
  exec_apparmor_profile: sample(['x', '-x'], ['%z']),
  exec_smack_process_label: NAME,
  exec_selinux_context: sample(['a:b:c:d'], ['%z']),
  exec_input_text: sample([String.raw`x\n%%`], ['%z', String.raw`\y`]),
  exec_input_data: sample(['eA=='], ['*']),
  unit_path_printf: RAW_PATH,
  pid_file: sample(['/run/x%%'], ['/%z']),
  path_spec: RAW_PATH,
  ip_filter_bpf_progs: sample(['/x%%'], ['/%z', 'x']),
  working_directory: sample(['/x y%%', '~', '-/x'], ['/%z', 'x']),
  colon_separated_paths: sample(['/a:/b%%'], ['/%z', 'x']),
  namespace_path_strv: sample(['/x "-/a b%%" +/y -+/z'], ['/%z', 'x']),
  unit_mounts_for: PATHS,
  unit_path_strv_printf: PATHS,
  unit_deps: sample(['a.service b.socket'], ['%z.service', 'network']),
  service_sockets: sample(['a.socket b.socket'], ['%z.socket', 'a.service']),
  trigger_unit: sample(['a.service'], ['%z.service', 'a']),
  socket_service: sample(['a.service'], ['%z.service', 'a.socket']),
  unit_slice: sample(['a.slice'], ['%z.slice', 'a.service']),
  exec: sample(
    [
      '/bin/sh "a b" $$5 %%',
      '-/bin/sh',
      '+/bin/sh',
      '!/bin/sh',
      '@/bin/sh sh',
      '|/bin/sh',
    ],
    ['/bin/sh %z', './x'],
  ),
  environ: sample(['"A=b c" B=%%'], ['A=%z', '5=x']),
  log_extra_fields: sample(['A=b "C=d %%"'], ['A=%z', 'a=b']),
  unit_env_file: sample(['/x y%%', '-/x'], ['/%z', 'x']),
  pass_environ: sample(['A B'], ['%z', '5']),
  unset_environ: sample(['A B=c'], ['%z', '5']),
  root_image_options: sample(['root:ro usr:nosuid'], ['root:%z']),
  tags: sample(['a b'], ['%z']),
  bind_paths: sample(['/a /a:/b -/a:/b:norbind /a:/b:rbind'], ['/%z', 'x']),
  temporary_filesystems: sample(['/x /y:ro,mode=0700'], ['/%z', 'x']),
  mount_images: sample(['/x.raw:/y -/x.raw:/y:root:ro'], ['/%z:/y', 'x:/y']),
  extension_images: sample(['/x.raw -/x.raw:nosuid'], ['/%z', 'x']),
  load_credential: sample(['id:/x', 'id'], ['id:/%z']),
  import_credential: sample(['a.*', 'a.*:b.'], ['%z']),
  open_file: sample(['/x:n:append,graceful', '/%z'], ['x', '/x:n:nonsense']),
  exec_input: sample(
    [
      'null',
      'tty',
      'tty-force',
      'tty-fail',
      'tty-graceful',
      'data',
      'socket',
      'fd:stdin',
      'file:/x%%',
    ],
    ['nonsense', 'file:/%z'],
  ),
  exec_output: sample(
    [
      'inherit',
      'null',
      'tty',
      'journal',
      'kmsg',
      'journal+console',
      'kmsg+console',
      'socket',
      'fd:stdout',
      'file:/x%%',
      'append:/x',
      'truncate:/x',
    ],
    ['nonsense', 'append:/%z'],
  ),
  emergency_action: sample(
    [
      'none',
      'exit',
      'exit-force',
      'reboot',
      'reboot-force',
      'reboot-immediate',
      'poweroff',
      'poweroff-force',
      'poweroff-immediate',
      'soft-reboot',
      'soft-reboot-force',
      'kexec',
      'kexec-force',
      'halt',
      'halt-force',
      'halt-immediate',
    ],
    ['nonsense'],
  ),
  set_status: sample(
    [
      `1 ${[...words('SignalName'), ...words('ExitStatusName')].join(' ')} RTMIN+3 RTMAX-3`,
    ],
    ['x', 'SIGIOT'],
  ),
  documentation: sample(['https://x man:a(1) file:/x%%'], ['man:%z', 'x']),
  capability_set: sample([words('Capability').join(' '), '~CAP_CHOWN', ''], []),
  syscall_filter: sample(
    ['@system-service', '~@clock:EPERM read:kill'],
    ['nonsense'],
  ),
  syscall_log: sample(['@clock', '~read'], ['nonsense']),
  syscall_archs: sample(
    [words('SystemCallArchitecture').join(' ')],
    ['alpha', 'nonsense'],
  ),
  syscall_errno: sample([...words('ErrorName'), 'kill'], ['ENOPE']),
  address_families: sample(
    ['AF_INET AF_UNIX', '~AF_PACKET', 'none'],
    ['AF_NOPE'],
  ),
  restrict_filesystems: sample([words('FileSystem').join(' '), '~ext4'], []),
  restrict_network_interfaces: sample(['eth0 eth1', '~eth0'], ['a/b']),
  io_uring_filter: sample(['nop', '~nop'], ['nonsense']),
  log_filter_patterns: sample(['x.*', '~%z'], []),
  service_refresh_on_reload: sample(
    ['true', 'false', 'extensions credentials', '~extensions'],
    ['nonsense'],
  ),
  bpf_delegate_commands: sample(['BPFMapCreate,BPFProgLoad', 'any'], []),
  bpf_delegate_maps: sample(['BPFMapTypeHash', 'any'], []),
  bpf_delegate_programs: sample(['BPFProgTypeKprobe', 'any'], []),
  bpf_delegate_attachments: sample(['BPFCgroupInetIngress', 'any'], []),
  exec_secure_bits: sample([words('SecureBit').join(' ')], []),
  exec_coredump_filter: sample(
    [words('CoredumpMapping').join(' ')],
    ['nonsense'],
  ),
  delegate: sample(
    ['true', 'false', words('CGroupController').join(' ')],
    ['nonsense'],
  ),
  disable_controllers: sample(
    [words('CGroupController').join(' ')],
    ['nonsense'],
  ),
  unit_cpu_set: sample(['0-3 5'], ['x']),
  numa_mask: sample(['0 2-3', 'all'], ['x']),
  exec_cpu_affinity: sample(['0-3 5', 'numa'], ['x']),
  device_allow: sample(
    ['/dev/null rw', 'char-pts rwm', 'block-* r'],
    ['/dev/null x', '/dev/%z r'],
  ),
  io_device_weight: sample(['/dev/null 100'], ['/dev/null 0', '/dev/%z 100']),
  io_device_latency: sample(['/dev/null 5ms'], ['/dev/null soon']),
  io_limit: sample(['/dev/null 1M'], ['/dev/null x']),
  in_addr_prefixes: sample(
    ['any localhost link-local multicast', '10.0.0.0/8 ::1'],
    ['nonsense'],
  ),
  cgroup_socket_bind: sample(
    ['any', 'ipv4:tcp:80', 'tcp:1000-2000', 'udp', 'ipv6'],
    ['nonsense', 'ipv4:tcp:80 ipv6'],
  ),
  cgroup_nft_set: sample(['cgroup:inet:t:s user:ip:t:s'], ['nonsense']),
  bpf_foreign_program: sample(
    ['egress:/sys/x%%'],
    ['nonsense:/x', 'egress:/%z'],
  ),
  log_level: enumeration('LogLevel'),
  log_facility: enumeration('LogFacility'),
  managed_oom_rules: sample(['a b'], ['a/b']),
  luo_sessions: sample(['a b'], []),
  xattr: sample(['user.a=b%%'], ['%z=b']),
  ip_tos: sample(
    ['low-delay', 'throughput', 'reliability', 'low-cost', '5'],
    ['nonsense'],
  ),
  socket_protocol: sample(['udplite', 'sctp', 'mptcp', 'mptcp-auto'], ['tcp']),
  managed_oom_mode: sample(['auto', 'kill'], ['nonsense']),
  oom_policy: sample(['continue', 'stop', 'kill'], ['nonsense']),
  pressure_watch: sample(['yes', 'no', 'auto', 'skip'], ['nonsense']),
  protect_hostname: sample(
    ['true', 'false', 'private', 'yes:h', 'private:h'],
    ['nonsense'],
  ),
  service_type: enumeration('ServiceType'),
  service_exit_type: enumeration('ServiceExitType'),
  service_restart: sample(words('ServiceRestart'), ['false', 'nonsense']),
  service_restart_mode: enumeration('ServiceRestartMode'),
  service_timeout_failure_mode: enumeration('ServiceTimeoutFailureMode'),
  notify_access: enumeration('NotifyAccess'),
  exec_preserve_mode: enumeration('ExecPreserveMode'),
  collect_mode: enumeration('CollectMode'),
  job_mode: enumeration('JobMode'),
  kill_mode: enumeration('KillMode'),
  exec_io_class: enumeration('IOSchedulingClass'),
  exec_cpu_sched_policy: enumeration('CPUSchedulingPolicy'),
  numa_policy: enumeration('NUMAPolicy'),
  exec_keyring_mode: enumeration('ExecKeyringMode'),
  protect_proc: enumeration('ProtectProc'),
  proc_subset: enumeration('ProcSubset'),
  private_tmp: enumeration('PrivateTmp'),
  private_users: enumeration('PrivateUsers'),
  protect_control_groups: enumeration('ProtectControlGroups'),
  protect_system: enumeration('ProtectSystem'),
  protect_home: enumeration('ProtectHome'),
  exec_mount_propagation_flag: enumeration('MountPropagationFlag'),
  exec_utmp_mode: enumeration('ExecUtmpMode'),
  exec_memory_thp: enumeration('MemoryTHP'),
  device_policy: enumeration('CGroupDevicePolicy'),
  managed_oom_preference: enumeration('ManagedOOMPreference'),
  cpuset_partition: enumeration('CPUSetPartition'),
  socket_bind: enumeration('SocketBindIPv6Only'),
  socket_timestamping: enumeration('SocketTimestamping'),
  socket_defer_trigger: enumeration('SocketDeferTrigger'),
  timer_calendar: sample(['Mon *-*-* 09:00:00 Asia/Amman'], ['nonsense']),
  timer_span: sample(['5', '1h 30min'], ['soon']),
  listen_socket: sample(['/run/x y%%', '@abs'], ['/%z', 'x']),
  listen_packet: sample(
    ['/run/x y%%', '@abs'],
    ['/%z', '80', '127.0.0.1:80', 'vsock:2:1234'],
  ),
  listen_path: sample(['/run/x%%'], ['/%z', 'x']),
  listen_netlink: sample(['kobject-uevent 1', 'route'], ['%z', 'nonsense']),
  listen_message_queue: sample(['/x%%'], ['/%z', 'x']),
  unit_condition_path: sample(['/x y%%', '!/x', '|/x', '|!/x'], ['/%z', 'x']),
  condition_text: sample(['x%%', '!x', '|x'], ['%z']),
  condition_string: sample(['x', '|!x'], ['%z']),
  condition_pressure: sample(['50%', 'user.slice:50%/5min'], ['%z']),
  condition_boolean: sample(['true', '!true'], ['%z']),
  condition_virtualization: sample(['true', 'container'], ['%z']),
  condition_architecture: sample(['x86-64'], ['%z']),
  condition_capability: sample(['CAP_CHOWN'], ['%z']),
  condition_size: sample(['>= 1G'], ['%z']),
  condition_count: sample(['>= 2'], ['%z']),
  condition_version: sample(['>= 5.4'], ['%z']),
  limit_count: sample(
    ['5', '5:10', 'infinity', '5:infinity'],
    ['x', '10:5', '1M', '5min'],
  ),
  limit_size: sample(
    ['5', '5M', '1K:1M', 'infinity', '1G:infinity'],
    ['x', '10:5', '5min', '5s'],
  ),
  limit_span: sample(
    ['5s', '1min', '5s:1h 30min', 'infinity', '5us:infinity'],
    ['x', '10s:5s', '1K', '1G'],
  ),
  limit_nice: sample(
    ['5', '+5', '-5', '5:10', '+5:-5'],
    ['infinity', '5:infinity', '1K', '5s'],
  ),
  directories_linked: sample(['foo bar', 'a:b a::ro a:b:ro'], ['%z', '/x']),
  directories_configuration: sample(
    ['foo bar', 'a::ro'],
    ['%z', '/x', 'a:b', 'a:b:ro'],
  ),
  credential_text: sample([String.raw`id:a\nb%z`], ['%z:a']),
  credential_encrypted: sample(['id:eA=='], ['%z:eA==', 'id:a*b']),
  namespaces_restricted: sample(
    ['true', 'false', 'net user', '~net user'],
    ['nonsense'],
  ),
  namespaces_delegated: sample(
    ['true', 'false', 'net ipc', '~net'],
    ['user', 'net user', 'nonsense'],
  ),
  // The manager does not read [Install]: the test of `enable` does.
  install_units: sample([], []),
  install_also: sample([], []),
  install_instance: sample([], []),
};

/** The sections that a unit file of the type can have and the manager reads. A scope has no file. */
const UNIT_FILES = [
  ['Unit', 'service'],
  ['Service', 'service'],
  ['Socket', 'socket'],
  ['Mount', 'mount'],
  ['Automount', 'automount'],
  ['Swap', 'swap'],
  ['Path', 'path'],
  ['Timer', 'timer'],
  ['Slice', 'slice'],
] as const;

interface Setting {
  file: string;
  section: string;
  key: string;
  value: string;
}

/** One unit file for each sample, so a file that systemd refuses as a whole hides no other line. */
function settings(judgement: keyof Sample): Setting[] {
  return UNIT_FILES.flatMap(([section, type]) =>
    Object.entries(SECTIONS[section])
      // The name of a slice gives its parent, so no other one is right there.
      .filter(([key]) => section !== 'Slice' || key !== 'Slice')
      .flatMap(([key, kind]) =>
        SAMPLES[kind][judgement].map((value) => ({
          section,
          key,
          value,
          type,
        })),
      ),
  ).map(({ type, ...setting }, index) => ({
    file: `s${index}.${type}`,
    ...setting,
  }));
}

/** What `systemd-analyze verify` says about the setting of each file. */
async function complaints(
  machine: Machine,
  units: readonly Setting[],
): Promise<Map<string, string>> {
  await machine.writeFiles(
    units.map(({ file, section, key, value }) => ({
      path: `/units/${file}`,
      data: `[${section}]\n${key}=${value}\n`,
      mode: 0o644,
    })),
  );
  const { output } = await machine.exec({
    Cmd: ['sh', '-c', 'cd /units && systemd-analyze --man=no verify ./*'],
    ...ROOT,
  });
  return new Map(
    Array.from(output.matchAll(/[^/\s]+:2: .*/g), ([complaint]) => {
      const colon = complaint.indexOf(':');
      return [complaint.slice(0, colon), complaint.slice(colon)];
    }),
  );
}

/** Settings that the parser table and systemd.resource-control(5) give to the section, and that systemd ignores there: no type has them. */
const LEFT_OUT: Setting[] = [
  ...['Socket', 'Mount', 'Swap', 'Slice'].flatMap((section) => [
    { section, key: 'Delegate', value: 'true' },
    { section, key: 'DelegateSubgroup', value: 'x' },
  ]),
  ...['Socket', 'Mount', 'Swap'].flatMap((section) => [
    { section, key: 'ManagedOOMSwap', value: 'kill' },
    { section, key: 'ManagedOOMMemoryPressure', value: 'kill' },
    { section, key: 'ManagedOOMMemoryPressureLimit', value: '50%' },
    { section, key: 'ManagedOOMMemoryPressureDurationSec', value: '5' },
    { section, key: 'OOMRules', value: 'a' },
  ]),
].map((setting, index) => ({
  file: `s${index}.${setting.section.toLowerCase()}`,
  ...setting,
}));

void test('systemd 263 takes each value of its kind for each key, with each word of its enumeration', async (t) => {
  // Arrange
  const units = settings('accepts');
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act
  const said = await complaints(machine, units);

  // Assert
  assert.deepEqual(
    units.flatMap(({ file, section, key }) => {
      const message = said.get(file);
      return message !== undefined &&
        /ignoring|Invalid|Failed|Unknown/.test(message)
        ? [{ key: `${section}.${key}`, message }]
        : [];
    }),
    [],
  );
});

void test('systemd 263 ignores each key that the types leave out of a unit type', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act
  const said = await complaints(machine, LEFT_OUT);

  // Assert
  assert.deepEqual(
    LEFT_OUT.filter(
      ({ file }) =>
        said.get(file)?.includes('not supported for this unit type') !== true,
    ).map(({ section, key }) => `${section}.${key}`),
    [],
  );
});

void test('systemd 263 complains about each value that is not of the kind of its key', async (t) => {
  // Arrange
  const units = settings('refuses');
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act
  const said = await complaints(machine, units);

  // Assert
  assert.deepEqual(
    units
      .filter(({ file }) => !said.has(file))
      .map(({ key, value }) => `${key}=${value}`),
    [],
  );
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} ignores a device in Before, and in no other dependency key`, async (t) => {
    // Arrange
    const keys = Object.entries(SECTIONS.Unit)
      .filter(([, kind]) => kind === 'unit_deps')
      .map(([key]) => key);
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      keys.map((key) => ({
        path: `/units/${key}.service`,
        data: `[Unit]\n${key}=x.device\n[Service]\nExecStart=/bin/true\n`,
        mode: 0o644,
      })),
    );

    // Act
    const { output } = await machine.exec({
      Cmd: ['sh', '-c', 'cd /units && systemd-analyze --man=no verify ./*'],
      ...ROOT,
    });

    // Assert
    assert.deepEqual(
      Array.from(
        output.matchAll(/^(\w+)\.service: .*x\.device ignored/gm),
        ([, key]) => key,
      ),
      ['Before'],
    );
  }),
);

/** The words of SecureBits= that systemd 259 does not have, as the generated file names them. */
const NEW_SECURE_BITS = Array.from(
  /systemd 259 does not have ([^.]+)\. \*\/\nexport type SecureBit =/
    .exec(GENERATED)?.[1]
    ?.matchAll(/`([^`]+)`/g) ?? [],
  ([, word]) => word,
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} reads each word of SecureBits, but 259 not those that the generated file names`, async (t) => {
    // Arrange
    const bits = words('SecureBit');
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      bits.map((word) => ({
        path: `/etc/systemd/system/${word}.service`,
        data: `[Service]\nExecStart=/bin/true\nSecureBits=${word}\n`,
        mode: 0o644,
      })),
    );

    // Act
    const { exitCode, stdout, output } = await machine.exec({
      Cmd: [
        'sh',
        '-ec',
        'systemctl daemon-reload; for unit in "$@"; do systemctl show --value -p SecureBits "$unit.service"; done',
        'sh',
        ...bits,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(exitCode, 0, output);
    // systemd gives no message for a word that it does not have, and then has no bit.
    const none = stdout
      .trim()
      .split('\n')
      .map((value) => value === '0');
    assert.equal(NEW_SECURE_BITS.length, 6);
    assert.deepEqual(
      bits.filter((_, index) => none[index]),
      distribution.release === 259 ? NEW_SECURE_BITS : [],
    );
  }),
);

/** The keys that a systemd reads, and that no page of 263 documents for the section. */
const UNDOCUMENTED = new Map([
  [
    'Unit',
    [
      'BindTo',
      'OnFailureIsolate',
      'PropagateReloadFrom',
      'PropagateReloadTo',
      'RequiresOverridable',
      'RequisiteOverridable',
      'StartLimitInterval',
    ],
  ],
  [
    'Service',
    [
      'FailureAction',
      'InaccessibleDirectories',
      'PermissionsStartOnly',
      'ReadOnlyDirectories',
      'ReadWriteDirectories',
      'RebootArgument',
      'StartLimitAction',
      'StartLimitBurst',
      'StartLimitInterval',
    ],
  ],
  ...['Socket', 'Mount', 'Swap'].map((section): [string, string[]] => [
    section,
    ['InaccessibleDirectories', 'ReadOnlyDirectories', 'ReadWriteDirectories'],
  ]),
  ['Scope', ['TimeoutStopSec']],
]);
/** Of 259, and gone in 263. */
const REMOVED = [
  'DefaultMemoryLow',
  'DefaultMemoryMin',
  'DefaultStartupMemoryLow',
];

/** `Section.Key` for each key that the systemd of the machine reads. */
async function readKeys(machine: Machine): Promise<string[]> {
  const { stdout } = await machine.exec({
    Cmd: ['/usr/lib/systemd/systemd', '--dump-configuration-items'],
    ...ROOT,
  });
  return stdout
    .split(/^\[/m)
    .slice(1)
    .flatMap((block) => {
      const section = block.slice(0, block.indexOf(']'));
      return Array.from(
        block.matchAll(/^\w+(?==)/gm),
        ([key]) => `${section}.${key}`,
      );
    });
}

const typedKeys = Object.entries(SECTIONS).flatMap(([section, keys]) =>
  Object.keys(keys).map((key) => `${section}.${key}`),
);
const untypedKeys = [
  ...[...UNDOCUMENTED].flatMap(([section, keys]) =>
    keys.map((key) => `${section}.${key}`),
  ),
  ...LEFT_OUT.map(({ section, key }) => `${section}.${key}`),
];

void test('the generated file has each key that systemd 263 reads and a page documents, but those that it ignores, and no other', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act
  const read = await readKeys(machine);

  // Assert
  assert.deepEqual(read.toSorted(), [...typedKeys, ...untypedKeys].toSorted());
});

void test('the generated file has each key that systemd 259 reads, but the undocumented ones, the ignored ones and those that are gone in 263', async (t) => {
  // Arrange
  await using machine = await startMachine(UBUNTU, t.signal);

  // Act
  const read = await readKeys(machine);

  // Assert
  const known = new Set([...typedKeys, ...untypedKeys]);
  assert.deepEqual(
    new Set(
      read
        .filter((key) => !known.has(key))
        .map((key) => key.slice(key.indexOf('.') + 1)),
    ),
    new Set(REMOVED),
  );
});

void test('the properties of a manager and the states of each unit type are those that systemctl of systemd 263 prints', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);

  // Act
  const properties = await machine.exec({
    Cmd: ['systemctl', 'show', '--all'],
    ...ROOT,
  });
  const states = await machine.exec({
    Cmd: ['systemctl', '--state=help'],
    ...ROOT,
  });

  // Assert
  assert.deepEqual(
    new Set(Array.from(properties.stdout.matchAll(/^\w+(?==)/gm), String)),
    new Set(words('ManagerProperty')),
  );
  const types = {
    'unit load': 'LoadState',
    'unit active': 'ActiveState',
    automount: 'AutomountSubState',
    device: 'DeviceSubState',
    mount: 'MountSubState',
    path: 'PathSubState',
    scope: 'ScopeSubState',
    service: 'ServiceSubState',
    slice: 'SliceSubState',
    socket: 'SocketSubState',
    swap: 'SwapSubState',
    target: 'TargetSubState',
    timer: 'TimerSubState',
  };
  const printed = new Map(
    states.stdout.split('\n\n').map((block) => {
      const [title, ...names] = block.trim().split('\n');
      return [
        title?.replace(/^Available (.+?)(?: unit substates| states):$/, '$1'),
        names,
      ];
    }),
  );
  for (const [title, type] of Object.entries(types))
    assert.deepEqual(new Set(printed.get(title)), new Set(words(type)), type);
});

void test('systemctl enable of systemd 263 reads each key of [Install], with more than one unit in a line', async (t) => {
  // Arrange
  await using machine = await startMachine(DEBIAN, t.signal);
  const folder = '/tree/etc/systemd/system';
  const install = {
    WantedBy: 'a.target b.target',
    RequiredBy: 'c.target d.target',
    UpheldBy: 'e.target f.target',
    Alias: 'y.service z.service',
    Also: 'v.service template@.service',
  } satisfies Record<Exclude<keyof InstallKeys, 'DefaultInstance'>, string>;
  const file = (name: string, keys: Record<string, string>) => ({
    path: `${folder}/${name}`,
    data: `[Service]\nExecStart=/bin/true\n[Install]\n${Object.entries(keys)
      .map(([key, value]) => `${key}=${value}\n`)
      .join('')}`,
    mode: 0o644,
  });
  await machine.writeFiles([
    file('u.service', install),
    file('v.service', { WantedBy: 'v.target' }),
    file('template@.service', {
      WantedBy: 't.target',
      DefaultInstance: 'main',
    }),
  ]);

  // Act
  const enable = await machine.exec({
    Cmd: ['systemctl', '--root=/tree', 'enable', 'u.service'],
    ...ROOT,
  });

  // Assert
  assert.equal(enable.exitCode, 0, enable.output);
  const links = await machine.exec({
    Cmd: ['find', folder, '-type', 'l', '-printf', '%P\\n'],
    ...ROOT,
  });
  assert.deepEqual(links.stdout.trim().split('\n').toSorted(), [
    'a.target.wants/u.service',
    'b.target.wants/u.service',
    'c.target.requires/u.service',
    'd.target.requires/u.service',
    'e.target.upholds/u.service',
    'f.target.upholds/u.service',
    't.target.wants/template@main.service',
    'v.target.wants/v.service',
    'y.service',
    'z.service',
  ]);
});

void test('the check of the generated file passes for the same text, and names the first line of a changed one', async () => {
  const { drift } = Drift.parse(
    await import(new URL('../scripts/drift.ts', import.meta.url).href),
  );

  assert.equal(drift(GENERATED, GENERATED), undefined);
  assert.equal(
    drift('a\nb\n', 'a\nc\n'),
    'line 2; run npx nx run systemd:directives',
  );
  assert.equal(
    drift('a\n', 'a\nb\n'),
    'line 2; run npx nx run systemd:directives',
  );
});

void test.each(
  [
    {
      what: 'the first of two that changed',
      written: 'a\nb\nc\n',
      generated: 'a\nx\ny\n',
    },
    {
      what: 'the first that a file with no newline at its end lacks',
      written: 'a',
      generated: 'a\nb\nc',
    },
  ],
  ({ what, written, generated }) =>
    test(`the check of the generated file names one line: ${what}`, async () => {
      const { drift } = Drift.parse(
        await import(new URL('../scripts/drift.ts', import.meta.url).href),
      );

      assert.equal(
        drift(written, generated),
        'line 2; run npx nx run systemd:directives',
      );
    }),
);

/** Bodies of a function of execute-serialize.c, each with the items whose text it does not escape. */
const SERIALIZERS: { what: string; body: string; raw: string[] }[] = [
  {
    what: 'the text of the unit',
    body: 'r = serialize_item(f, "a", c->a); r = serialize_item_escaped(f, "b", c->b);',
    raw: ['a'],
  },
  {
    what: 'a word, a number and a text that is there or not',
    body: 'r = serialize_item(f, "a", mode_to_string(c->a)); r = serialize_item_format(f, "b", "%" PRIu64 " " USEC_FMT, c->b, c->c); r = serialize_item(f, "c", strempty(c->d ? c->d[i] : NULL));',
    raw: ['c'],
  },
  {
    what: 'one text of a format',
    body: 'r = serialize_item_format(f, c->a ? "a" : "b", "\\"%s%s %d\\"", c->b ? "-" : "", c->c, c->d);',
    raw: ['a', 'b'],
  },
  {
    what: 'a variable that a function escapes, after one of the same name that is not escaped',
    body: '{ char *s = NULL; s = strjoin("x:", c->a); r = serialize_item(f, "a", s); } { char *s = NULL; s = shell_escape(c->b, ":"); r = serialize_item(f, "b", s); }',
    raw: ['a'],
  },
  {
    what: 'a variable that grows',
    body: 'char *s = NULL, *t = NULL; asprintf(&s, "%04o", c->a); strextend(&s, " \\"", xescape(c->b, ":")); r = serialize_item(f, "a", s); asprintf(&t, "%s", c->a); strextend(&t, " "); r = serialize_item(f, "b", t);',
    raw: ['b'],
  },
  {
    what: 'a variable of a loop, and a set',
    body: 'char *e; SET_FOREACH(e, c->a) { r = serialize_item(f, "a", e); } r = serialize_string_set(f, "b", c->b);',
    raw: ['a', 'b'],
  },
  {
    what: 'a name that is made of parts',
    body: 'char *key = NULL; key = strjoin("a-", type_to_string(i), "-b"); /* serialize_item(f, "c", c->c); */ r = serialize_item(f, key, c->a);',
    raw: ['a-*-b'],
  },
];

void test.each(SERIALIZERS, ({ what, body, raw }) =>
  test(`the generator finds what systemd writes with no escape: ${what}`, async () => {
    const { rawItems } = Drift.parse(
      await import(new URL('../scripts/drift.ts', import.meta.url).href),
    );

    assert.deepEqual(
      rawItems(
        `static int first(const C *c, FILE *f) {\n${body}\n}\n\nstatic int second(void) {\n}\n`,
      ),
      new Set(raw),
    );
  }),
);

void test.each(
  [
    'r = serialize_new(f, "a", c->a);',
    'fputs(c->a, f);',
    'r = serialize_item(f, "a", new_text(c->a));',
    'char *s = NULL; r = new_text(c->a, &s); r = serialize_item(f, "a", s);',
    'r = serialize_item(f, "a", s);',
    'r = serialize_item_format(f, "a", "%.*s", c->a, c->b);',
    'r = serialize_item(f, "a", c->a',
  ],
  (body) =>
    test(`the generator stops at a line of systemd that it cannot read: ${body}`, async () => {
      const { rawItems } = Drift.parse(
        await import(new URL('../scripts/drift.ts', import.meta.url).href),
      );

      assert.throws(
        () => rawItems(`int first(const C *c, FILE *f) {\n${body}\n}\n`),
        /scripts\/drift\.ts cannot read/,
      );
    }),
);

/** The parses of scripts/directives.ts, which no file of this TypeScript project can import either. */
const Parses = z.object({
  parsers: z.custom<
    (table: string) => ReadonlyMap<string, ReadonlyMap<string, string>>
  >((value) => typeof value === 'function'),
  sourceWords: z.custom<
    (
      sources: ReadonlyMap<string, string>,
    ) => ReadonlyMap<string, readonly string[]>
  >((value) => typeof value === 'function'),
  unitTypeFields: z.custom<(readers: string) => ReadonlyMap<string, string>>(
    (value) => typeof value === 'function',
  ),
});

void test('the generator stops at a line of the parser table that it cannot read', async () => {
  const { parsers } = Parses.parse(
    await import(new URL('../scripts/directives.ts', import.meta.url).href),
  );
  const line =
    'Unit.Description, config_parse_unit_string_printf, 0, offsetof(Unit, description)';
  const unreadable = line.replace('Unit.Description,', 'Unit.Description');

  assert.deepEqual(
    parsers(line),
    new Map([['Unit', new Map([['Description', 'unit_string_printf']])]]),
  );
  assert.throws(() => parsers(`${line}\n${unreadable}`), {
    message: `src/core/load-fragment-gperf.gperf.in has a line that I cannot read: ${unreadable}`,
  });
});

void test('the generator stops at a file of systemd whose SHA-256 is not the pinned one', async () => {
  const otherFiles = `data:text/javascript,${encodeURIComponent(
    "globalThis.fetch = async () => new Response('another text');",
  )}`;

  const run = await new Command(
    process.execPath,
    [
      '--import',
      otherFiles,
      join(import.meta.dirname, '../scripts/directives.ts'),
      '--check',
    ],
    { env: process.env, clock: globalThis },
  ).run();

  assert.equal(run.exitCode, 1, run.output);
  assert.match(
    run.stderr,
    /src\/\S+ at v259: sha256 [0-9a-f]{64}, pinned [0-9a-f]{64}/,
  );
});

const COREDUMP = `static const char *const coredump_filter_table[_COREDUMP_FILTER_MAX] = {
        [COREDUMP_FILTER_ELF_HEADERS]  = "elf-headers",
};

        if (streq(n, "all")) {
`;
/** A little of each file that has words, with the shape that systemd 263 has. */
const wordSources = (coredump: string) =>
  new Map([
    ['src/shared/coredump-util.c', coredump],
    [
      'src/basic/syslog-util.c',
      'static const char *const log_facility_unshifted_table[LOG_NFACILITIES] = {\n        [LOG_FAC(LOG_KERN)] = "kern",\n};\n\nstatic const char *const log_level_table[] = {\n        [LOG_EMERG] = "emerg",\n};\n',
    ],
    [
      'src/shared/securebits-util.c',
      '\nint secure_bits_from_string(const char *s) {\n        if (streq(word, "noroot"))\n}\n',
    ],
    [
      'src/basic/namespace-util.c',
      '        [NAMESPACE_NET] = { "net", "ns/net", CLONE_NEWNET, },\n',
    ],
    [
      'man/systemd.exec.xml',
      'Takes one of the architecture identifiers <constant>arm64</constant>. Which',
    ],
  ]);

void test('the generator takes the words of CoredumpMapping from the table and from the function that reads them', async () => {
  const { sourceWords } = Parses.parse(
    await import(new URL('../scripts/directives.ts', import.meta.url).href),
  );

  assert.deepEqual(sourceWords(wordSources(COREDUMP)).get('CoredumpMapping'), [
    'elf-headers',
    'all',
  ]);
});

void test.each(
  [
    { part: 'the table', from: '= "elf-headers"', to: '= ELF_HEADERS' },
    { part: 'the function', from: 'streq(n, "all")', to: 'streq(word, "all")' },
  ],
  ({ part, from, to }) =>
    test(`the generator stops when ${part} gives no word of CoredumpMapping`, async () => {
      const { sourceWords } = Parses.parse(
        await import(new URL('../scripts/directives.ts', import.meta.url).href),
      );

      assert.throws(
        () => sourceWords(wordSources(COREDUMP.replace(from, to))),
        /^Error: No words for CoredumpMapping in a part of its source$/,
      );
    }),
);

const READERS = `
int config_parse_delegate(
                const char *unit) {
        if (!unit_vtable[t]->can_delegate) {
                return 0;
        }
}

int config_parse_managed_oom_mode(
                const char *unit) {
        if (!unit_vtable[t]->can_set_managed_oom)
                return 0;
}
`;

void test('the generator finds the functions that ask what a unit type can do', async () => {
  const { unitTypeFields } = Parses.parse(
    await import(new URL('../scripts/directives.ts', import.meta.url).href),
  );

  assert.deepEqual(
    unitTypeFields(READERS),
    new Map([
      ['delegate', 'can_delegate'],
      ['managed_oom_mode', 'can_set_managed_oom'],
    ]),
  );
});

void test.each(['can_delegate', 'can_set_managed_oom'], (field) =>
  test(`the generator stops when no function asks for ${field}, whose group would have no key`, async () => {
    const { unitTypeFields } = Parses.parse(
      await import(new URL('../scripts/directives.ts', import.meta.url).href),
    );

    assert.throws(
      () =>
        unitTypeFields(
          READERS.replace(
            `unit_vtable[t]->${field}`,
            `unit_can(t, "${field}")`,
          ),
        ),
      new RegExp(`has no function that asks for ${field}$`),
    );
  }),
);

void test.each(
  [
    {
      where: 'a function of its own',
      source: `${READERS}\nint config_parse_freeze(\n                const char *unit) {\n        if (!unit_vtable[t]->can_freeze)\n                return 0;\n}\n`,
    },
    {
      where: 'a function that asks for a known one first',
      source: READERS.replace(
        '        }\n',
        '        }\n        if (!unit_vtable[t]->can_freeze)\n                return 0;\n',
      ),
    },
  ],
  ({ where, source }) =>
    test(`the generator stops at a field of a unit type that it does not know, in ${where}`, async () => {
      const { unitTypeFields } = Parses.parse(
        await import(new URL('../scripts/directives.ts', import.meta.url).href),
      );

      assert.throws(
        () => unitTypeFields(source),
        /has a function that asks for can_freeze\. /,
      );
    }),
);

void test('a key compiles only in the section that has it, and only with a value of its kind', () => {
  const unit: UnitKeys<'any'> = {
    After: ['network.target', 'dev-sda.device'],
    Before: ['a.mount'],
    FailureAction: 'exit',
    ConditionPathExists: ['/x', { value: '/y', not: true }],
    ConditionMemory: [{ is: '>=', than: '1G' }],
  };
  const service: ServiceKeys = {
    ExecStart: [['/bin/echo', 'a b', { variable: 'HOME' }]],
    Restart: 'on-failure',
    TimeoutStopSec: '90s',
    SuccessExitStatus: ['TEMPFAIL', 'SIGTERM'],
  };
  const process: ExecKeys = {
    LimitNICE: { soft: '+5', hard: -5 },
    LimitNOFILE: { soft: 1024, hard: 'infinity' },
    LimitFSIZE: '1G',
    LimitCPU: '1h',
    LimitRTTIME: '200ms',
    CapabilityBoundingSet: 'none',
    AmbientCapabilities: ['CAP_NET_BIND_SERVICE'],
    Personality: 'x86',
    NUMAMask: 'all',
    ConfigurationDirectory: ['a', { path: 'b', readOnly: true }],
    DelegateNamespaces: ['net', 'ipc'],
    SetCredentialEncrypted: { id: new Uint8Array([1]) },
    SystemCallArchitectures: ['native', 'mips64-n32'],
  };
  const socket: SocketKeys = {
    SocketMode: 0o600,
  };
  const timer: TimerKeys = { OnBootSec: ['5min'], WakeSystem: true };

  const wrongKeys = {
    // @ts-expect-error A timer runs no program.
    Timer: { ExecStart: [['/bin/true']] } satisfies TimerKeys,
    // @ts-expect-error Only a timer has a boot trigger.
    Service: { OnBootSec: ['5min'] } satisfies ServiceKeys,
    // @ts-expect-error A path has no address.
    Path: { ListenStream: 80 } satisfies PathKeys,
    // @ts-expect-error Only a service and a scope can delegate.
    Socket: { Delegate: true } satisfies ResourceControlKeys & SocketKeys,
    // @ts-expect-error systemd-oomd watches no mount.
    Mount: { OOMRules: ['a'] } satisfies MountKeys & ResourceControlKeys,
    // @ts-expect-error A slice cannot delegate.
    Slice: { Delegate: true } satisfies ManagedOOMKeys &
      ResourceControlKeys &
      SliceKeys,
  };
  const wrongValues: readonly [section: string, keys: object][] = [
    // @ts-expect-error A name has its suffix.
    ['Unit', { After: ['network'] } satisfies UnitKeys<'any'>],
    // @ts-expect-error systemd ignores it: "(.device units cannot be delayed)".
    ['Unit', { Before: ['dev-sda.device'] } satisfies UnitKeys<'any'>],
    // @ts-expect-error A user manager cannot reboot the machine.
    ['Unit', { FailureAction: 'reboot' } satisfies UnitKeys<'any'>],
    // @ts-expect-error No span of time.
    ['Service', { TimeoutStopSec: 'soon' } satisfies ServiceKeys],
    // @ts-expect-error No word of Restart=.
    ['Service', { Restart: 'sometimes' } satisfies ServiceKeys],
    // @ts-expect-error systemd refuses `Restart=false`: the word is `no`.
    ['Service', { Restart: false } satisfies ServiceKeys],
    // @ts-expect-error A nice level has an end.
    ['Service', { LimitNICE: 'infinity' } satisfies ExecKeys],
    // @ts-expect-error A count has no unit.
    ['Service', { LimitNOFILE: '1M' } satisfies ExecKeys],
    // @ts-expect-error The other counts are the same.
    ['Service', { LimitLOCKS: '5min' } satisfies ExecKeys],
    // @ts-expect-error A size is no time.
    ['Service', { LimitFSIZE: '5min' } satisfies ExecKeys],
    // @ts-expect-error Processor time is no size: systemd reads `1M` as a month.
    ['Service', { LimitCPU: '1M' } satisfies ExecKeys],
    // @ts-expect-error The same for real time.
    ['Service', { LimitRTTIME: '1K' } satisfies ExecKeys],
    // @ts-expect-error systemd takes a set with no name for an empty one, so the word is `none`.
    ['Service', { CapabilityBoundingSet: [] } satisfies ExecKeys],
    // @ts-expect-error Not one of the 12 words of systemd.exec(5).
    ['Service', { Personality: 'nonsense' } satisfies ExecKeys],
    // @ts-expect-error `all` stands alone.
    ['Service', { NUMAMask: ['all'] } satisfies ExecKeys],
    // @ts-expect-error Node.js has the name, and systemd does not.
    ['Service', { KillSignal: 'SIGIOT' } satisfies KillKeys],
    // @ts-expect-error The same for the other signals of a service.
    ['Service', { ReloadSignal: 'SIGPOLL' } satisfies ServiceKeys],
    // @ts-expect-error The same in a list of exit statuses.
    ['Service', { SuccessExitStatus: ['SIGINFO'] } satisfies ServiceKeys],
    [
      'Service',
      {
        // @ts-expect-error systemd-oomd waits for some time, and not for ever.
        ManagedOOMMemoryPressureDurationSec: 'infinity',
      } satisfies ManagedOOMKeys,
    ],
    // @ts-expect-error ConditionArchitecture= knows it, and a filter of system calls does not.
    ['Service', { SystemCallArchitectures: ['alpha'] } satisfies ExecKeys],
    // @ts-expect-error The user namespace cannot be delegated.
    ['Service', { DelegateNamespaces: ['user'] } satisfies ExecKeys],
    // @ts-expect-error The bytes, not their text.
    ['Service', { SetCredentialEncrypted: { id: 'eA==' } } satisfies ExecKeys],
    [
      'Service',
      {
        // @ts-expect-error This folder can have no symlink.
        ConfigurationDirectory: [{ path: 'a', symlink: 'b' }],
      } satisfies ExecKeys,
    ],
    // @ts-expect-error A key of SystemExecKeys: it works only in the system manager.
    ['Service', { User: 'nobody' } satisfies ExecKeys],
    // @ts-expect-error A user manager refuses the unit.
    ['Service', { DynamicUser: true } satisfies ExecKeys],
    [
      'Service',
      {
        // @ts-expect-error One stream has one file.
        StandardOutput: { file: '/a', append: '/b' },
      } satisfies ExecKeys,
    ],
    [
      'Service',
      {
        // @ts-expect-error The same for the other pair.
        StandardError: { append: '/a', truncate: '/b' },
      } satisfies ExecKeys,
    ],
    [
      'Service',
      {
        // @ts-expect-error A list could name one partition twice.
        RootImageOptions: ['root:ro', 'root:rw'],
      } satisfies SystemExecKeys,
    ],
    // @ts-expect-error No partition of systemd.exec(5).
    ['Service', { RootImageOptions: { disk: 'ro' } } satisfies SystemExecKeys],
    [
      'Service',
      {
        // @ts-expect-error A word is one variable.
        ExecStart: [['/bin/echo', { variable: 'A', variables: 'B' }]],
      } satisfies ServiceKeys,
    ],
    [
      'Service',
      {
        // @ts-expect-error systemd gives the shell its name.
        ExecStart: [{ shell: 'plain', argv0: 'x' }],
      } satisfies ServiceKeys,
    ],
    // @ts-expect-error A mode is a number.
    ['Socket', { SocketMode: 'rwx' } satisfies SocketKeys],
    // @ts-expect-error A list has a member.
    ['Timer', { OnBootSec: [] } satisfies TimerKeys],
  ];

  const absent = Object.entries(wrongKeys).flatMap(([section, keys]) =>
    Object.keys(keys).map((key) => `${section}.${key}`),
  );
  const present = [
    ...Object.entries({
      Unit: unit,
      Service: { ...service, ...process },
      Socket: socket,
      Timer: timer,
    }),
    ...wrongValues,
  ].flatMap(([section, keys]) =>
    Object.keys(keys).map((key) => `${section}.${key}`),
  );
  assert.deepEqual(
    absent.filter((key) => typedKeys.includes(key)),
    [],
  );
  assert.deepEqual(
    present.filter((key) => !typedKeys.includes(key)),
    [],
  );
});

void test('the sockets and the texts of the input compile only as the lines of one list', () => {
  const sockets: SocketKeys = {
    Listen: [
      { ListenStream: '/run/x' },
      { ListenDatagram: '/run/y' },
      { ListenStream: 80 },
      { ListenSequentialPacket: '@abstract' },
    ],
  };
  const input: ExecKeys = {
    StandardInput: {
      data: [
        { StandardInputText: 'a' },
        { StandardInputData: new Uint8Array([1]) },
        { StandardInputText: 'b' },
      ],
    },
  };
  const wrong: readonly object[] = [
    // @ts-expect-error The order between this key and another one would be lost.
    { ListenStream: ['/run/x'] } satisfies SocketKeys,
    // @ts-expect-error A list has a member.
    { Listen: [] } satisfies SocketKeys,
    // @ts-expect-error A line is one directive.
    { Listen: [{ ListenStream: 80, ListenDatagram: 80 }] } satisfies SocketKeys,
    // @ts-expect-error A line has a directive.
    { Listen: [{}] } satisfies SocketKeys,
    // @ts-expect-error Only a local socket has packets in sequence.
    { Listen: [{ ListenSequentialPacket: 80 }] } satisfies SocketKeys,
    // @ts-expect-error With no line, the word gives /dev/null.
    { StandardInput: 'data' } satisfies ExecKeys,
    // @ts-expect-error The same with an empty list.
    { StandardInput: { data: [] } } satisfies ExecKeys,
    {
      // @ts-expect-error The input is a file or data.
      StandardInput: { file: '/x', data: [{ StandardInputText: 'a' }] },
    } satisfies ExecKeys,
    // @ts-expect-error The program would read the text, and no /dev/null.
    { StandardInput: 'null', StandardInputText: ['a'] } satisfies ExecKeys,
    // @ts-expect-error The bytes are a line of the data.
    { StandardInputData: new Uint8Array([1]) } satisfies ExecKeys,
  ];
  const lines: Record<keyof ListenLines | keyof StandardInputLines, true> = {
    ListenStream: true,
    ListenDatagram: true,
    ListenSequentialPacket: true,
    ListenFIFO: true,
    ListenNetlink: true,
    ListenSpecial: true,
    ListenMessageQueue: true,
    ListenUSBFunction: true,
    StandardInputText: true,
    StandardInputData: true,
  };

  assert.equal([sockets, input, ...wrong].length, 12);
  assert.deepEqual(
    Object.keys(SECTIONS.Socket)
      .filter((key) => /^(?:Listen|StandardInput.)/.test(key))
      .toSorted(),
    Object.keys(lines).toSorted(),
  );
});
