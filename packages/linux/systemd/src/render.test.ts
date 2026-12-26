import assert from 'node:assert/strict';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';

import { assignments } from './assignment.ts';
import {
  KINDS,
  type Kind,
  type KindValues,
  SECTIONS,
  UNESCAPED,
} from './directives.generated.ts';
import { KEPT_KINDS } from './drop-in-file.ts';
import { instanceName } from './names.ts';
import { FAMILY_RESETS, render, renderDropIn } from './render.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  UBUNTU,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import {
  CalendarExpression,
  Specified,
  TimeSpanExpression,
  specified,
} from './values.ts';

const SPANS = [
  '5min',
  5,
  1.5,
  new TimeSpanExpression('1h 30', 3_630_000_000n),
] as const;
const FLAGS = [true, false] as const;
const TEXTS = ['a 100% "b\' \\c $d', specified`x%n`] as const;
const PATHS = ['/a 100% "b\' \\c:d', specified`/x%n`] as const;
const CONDITIONS = [true, { value: false, not: true, any: true }] as const;
/** Values of each kind, as a caller writes them. The live test over a reload needs two in a list that an assignment can have. */
const VALUES: { readonly [K in Kind]: readonly KindValues[K][] } = {
  bool: FLAGS,
  tristate: FLAGS,
  private_pids: FLAGS,
  private_bpf: FLAGS,
  sec: SPANS,
  sec_fix_0: [...SPANS, 'infinity'],
  sec_def_infinity: SPANS,
  service_timeout: SPANS,
  service_timeout_abort: SPANS,
  job_timeout_sec: SPANS,
  job_running_timeout_sec: SPANS,
  managed_oom_mem_pressure_duration_sec: SPANS,
  nsec: [...SPANS, '100ns'],
  unsigned: [3],
  int: [3],
  long: [3],
  exec_nice: [-5, 19],
  exec_oom_score_adjust: [-100],
  exec_io_priority: [4],
  exec_cpu_sched_prio: [1],
  swap_priority: [5],
  exit_status: [3],
  tty_size: [80],
  cg_weight: [100],
  concurrency_max: [3, 'infinity'],
  cg_cpu_weight: [100, 'idle'],
  mode: [0o644, 0o7],
  iec_size: [4096, '1M'],
  iec_size_long: [4096, '1M'],
  memory_limit: [4096, '1M', '50%', 'infinity'],
  tasks_max: [5, '50%', 'infinity'],
  cpu_quota: ['20%', '200%'],
  managed_oom_mem_pressure_limit: ['50%'],
  exec_quota: ['5%', '1G'],
  signal: ['SIGTERM', 9, 'RTMIN+3', 'RTMAX-3'],
  unit_string_printf: TEXTS,
  unit_description: TEXTS,
  reboot_parameter: TEXTS,
  mount_node: TEXTS,
  fdname: ['x y', specified`x%n`],
  bus_name: ['a.b'],
  user_group_compat: ['root', '1000', specified`%u`],
  user_group_strv_compat: ['root', '1000', specified`%u`],
  string: ['%z "a\' \\b'],
  delegate_subgroup: ['x', '%z'],
  personality: ['x86-64', 'x86'],
  exec_root_hash: ['/x', '/%z'],
  exec_root_hash_sig: ['/x', '/%z y'],
  image_policy: ['*', 'root=signed'],
  bind_network_interface: ['eth0'],
  socket_bindtodevice: ['eth0'],
  log_namespace: ['x'],
  exec_apparmor_profile: ['x', '-x'],
  exec_smack_process_label: ['x'],
  exec_selinux_context: ['a:b:c:d'],
  exec_input_text: ['a\nb\t\\"100%', ' x ', specified`%n`],
  exec_input_data: [new Uint8Array([0, 255])],
  unit_path_printf: PATHS,
  pid_file: ['/run/a 100% "b', specified`/run/%n`],
  path_spec: PATHS,
  ip_filter_bpf_progs: PATHS,
  working_directory: [...PATHS, '~', { path: '/x y', ignoreMissing: true }],
  colon_separated_paths: [...PATHS, '/x y', '/c'],
  namespace_path_strv: [
    ...PATHS,
    { path: '/a b', ignoreMissing: true, inRoot: true },
    { path: '/c', inRoot: true },
  ],
  unit_mounts_for: [...PATHS, '/x', '/y'],
  unit_path_strv_printf: PATHS,
  unit_deps: ['a\\x2db.service', specified`%N.socket`, 'c.service'],
  service_sockets: ['a\\x2db.socket', specified`%N.socket`],
  trigger_unit: ['a\\x2db.service'],
  socket_service: ['a\\x2db.service'],
  unit_slice: ['a.slice'],
  exec: [
    [
      '/bin/sh',
      'a b',
      '$5',
      '100%',
      '"\'\\\n;',
      { variable: 'HOME' },
      { variables: 'HOME' },
    ],
    {
      command: [{ search: 'sh' }],
      ignoreFailure: true,
      privileges: 'full',
      argv0: 'my sh',
    },
    { command: [specified`/bin/sh`], privileges: 'keep-user' },
    { shell: 'plain' },
    { shell: 'login', script: 'echo "$HOME" 100%', ignoreFailure: true },
  ],
  environ: [{ A: 'b c "$d\' \\100%\n', B: specified`%n`, C: '' }],
  log_extra_fields: [{ A: 'b c "$d\' \\100%', B: specified`%n` }],
  unit_env_file: [...PATHS, { path: '/x y', ignoreMissing: true }],
  pass_environ: ['A', 'B'],
  unset_environ: ['A', 'B=c d "\\\n$100%'],
  root_image_options: [{ root: 'ro', usr: 'nosuid' }],
  tags: ['a', 'b'],
  bind_paths: [
    "/a 100% b' \\c:d",
    specified`/x%n`,
    {
      source: '/a b',
      destination: '/c:d',
      ignoreMissing: true,
      recursive: false,
    },
    { source: '/a', destination: '/b' },
    '/c',
  ],
  temporary_filesystems: [
    '/a 100% "b\' c',
    specified`/x%n`,
    { path: '/y z', options: 'mode=0700,size=50%' },
    '/x',
    { path: '/y', options: 'mode=0700' },
  ],
  mount_images: [
    { source: '/x y.raw', destination: '/y', options: { root: 'ro' } },
    { source: '/x.raw', destination: '/z:z', ignoreMissing: true },
  ],
  extension_images: [
    '/a 100% b \\c',
    specified`/x%n`,
    { source: '/x.raw', options: { root: 'nosuid' }, ignoreMissing: true },
  ],
  load_credential: [
    'id',
    { id: 'id2', path: '/x%"y:z' },
    { id: 'id3', path: specified`/x%n` },
  ],
  import_credential: ['a.*', 'c.*:b.'],
  open_file: [
    { path: '/x' },
    { path: '/a:b %z "c\\d', name: 'n', mode: 'append', graceful: true },
    { path: '/g', graceful: true },
  ],
  exec_input: [
    'null',
    'fd:a 100%',
    'tty',
    'tty-force',
    'tty-fail',
    'tty-graceful',
    'socket',
    'fd:stdin',
    { file: '/x 100%' },
    {
      data: [
        { StandardInputText: 'a' },
        { StandardInputData: new Uint8Array([1]) },
      ],
    },
  ],
  exec_output: [
    'inherit',
    'null',
    'tty',
    'journal',
    'kmsg',
    'journal+console',
    'kmsg+console',
    'socket',
    'fd:stdout',
    { file: '/x 100%' },
    { append: specified`/x%n` },
    { truncate: '/x' },
  ],
  emergency_action: [
    'none',
    'exit',
    'exit-force',
    'reboot-immediate',
    'soft-reboot-force',
  ],
  set_status: [1, 'SIGTERM', 'RTMIN+3', 'TEMPFAIL'],
  documentation: ['https://x', 'man:a(1)', 'file:/a 100% b'],
  capability_set: [['CAP_CHOWN', 'CAP_KILL'], { deny: ['CAP_CHOWN'] }, 'none'],
  syscall_filter: [
    ['@system-service', 'read'],
    {
      deny: [
        '@clock',
        { call: 'read', error: 'EPERM' },
        { call: 'write', error: 'kill' },
      ],
    },
  ],
  syscall_log: [['@clock'], { deny: ['read'] }],
  syscall_archs: ['native', 'x86-64'],
  syscall_errno: ['EPERM', 'kill'],
  address_families: [['AF_INET', 'AF_UNIX'], { deny: ['AF_PACKET'] }, 'none'],
  restrict_filesystems: [['ext4', '@basic-api'], { deny: ['ext4'] }],
  restrict_network_interfaces: [['eth0', 'eth1'], { deny: ['eth0'] }],
  io_uring_filter: [['nop'], { deny: ['nop'] }],
  log_filter_patterns: [['x.*', 'a b%z'], { deny: ['~x', 'y'] }],
  service_refresh_on_reload: [
    true,
    false,
    ['extensions', 'credentials'],
    { deny: ['extensions'] },
  ],
  bpf_delegate_commands: [['BPFMapCreate', 'BPFProgLoad'], 'any'],
  bpf_delegate_maps: [['BPFMapTypeHash'], 'any'],
  bpf_delegate_programs: [['BPFProgTypeKprobe'], 'any'],
  bpf_delegate_attachments: [['BPFCgroupInetIngress'], 'any'],
  exec_secure_bits: ['keep-caps', 'noroot'],
  exec_coredump_filter: ['private-anonymous', 'elf-headers'],
  delegate: [true, false, ['cpu', 'io'], []],
  disable_controllers: ['cpu', 'io'],
  unit_cpu_set: ['0-3', 5],
  numa_mask: [['0-1', 3], 'all'],
  exec_cpu_affinity: [['0-3', 5], 'numa'],
  device_allow: [
    { device: '/dev/null', access: 'rw' },
    { device: 'char-*', access: 'r' },
    { device: '/dev/a "b%\\', access: 'm' },
  ],
  io_device_weight: [{ device: '/dev/null', value: 100 }],
  io_device_latency: [
    { device: '/dev/null', value: '5ms' },
    { device: '/dev/zero', value: 5 },
  ],
  io_limit: [{ device: '/dev/null', value: '1M' }],
  in_addr_prefixes: ['any', '10.0.0.0/8', '::1'],
  cgroup_socket_bind: [
    'any',
    { family: 'ipv4', protocol: 'tcp', ports: 80 },
    { protocol: 'tcp', ports: '1000-2000' },
    { family: 'ipv6' },
  ],
  cgroup_nft_set: [
    { source: 'cgroup', family: 'inet', table: 't', set: 's' },
    { source: 'user', family: 'ip', table: 't', set: 'u' },
  ],
  bpf_foreign_program: [{ type: 'egress', path: '/sys/x 100%' }],
  log_level: ['info'],
  log_facility: ['daemon'],
  managed_oom_rules: ['a', 'b'],
  luo_sessions: ['a', 'b'],
  xattr: [{ 'user.a': 'b 100%=c', 'user.d': 'e' }],
  ip_tos: ['low-delay', 5],
  socket_protocol: ['sctp', 'mptcp-auto'],
  managed_oom_mode: ['kill'],
  oom_policy: ['stop'],
  pressure_watch: [true, false, 'auto'],
  protect_hostname: [
    true,
    false,
    'private',
    { mode: 'yes', hostname: 'h' },
    { mode: 'private', hostname: 'h' },
  ],
  service_type: ['exec'],
  service_exit_type: ['cgroup'],
  service_restart: ['no', 'on-failure'],
  service_restart_mode: ['direct'],
  service_timeout_failure_mode: ['abort'],
  notify_access: ['main'],
  exec_preserve_mode: [true, false, 'restart'],
  collect_mode: ['inactive'],
  job_mode: ['replace'],
  kill_mode: ['mixed'],
  exec_io_class: ['idle'],
  exec_cpu_sched_policy: ['batch'],
  numa_policy: ['bind'],
  exec_keyring_mode: ['private'],
  protect_proc: ['invisible'],
  proc_subset: ['pid'],
  private_tmp: [false, 'disconnected'],
  private_users: [false, 'self'],
  protect_control_groups: [true, false, 'strict'],
  protect_system: [true, false, 'strict'],
  protect_home: [true, false, 'tmpfs'],
  exec_mount_propagation_flag: ['shared'],
  exec_utmp_mode: ['login'],
  exec_memory_thp: ['madvise'],
  device_policy: ['closed'],
  managed_oom_preference: ['avoid'],
  cpuset_partition: ['root'],
  socket_bind: ['both'],
  socket_timestamping: ['us'],
  socket_defer_trigger: [true, 'patient'],
  timer_calendar: [new CalendarExpression('Mon *-*-* 09:00:00 Asia/Amman', '')],
  timer_span: SPANS,
  listen_socket: [
    '/run/a 100% "b\\c',
    80,
    '127.0.0.1:80',
    '[::1]:80',
    'vsock:2:80',
    '@a b%',
    // A specifier "%b" has 32 characters, so without the second "%" the path is too long.
    '/run/%b%b%b%b',
    specified`%t/x`,
  ],
  listen_packet: ['/run/x y', '@abs'],
  listen_path: ['/run/x 100%'],
  listen_netlink: ['kobject-uevent 1', 'route'],
  listen_message_queue: ['/x%'],
  unit_condition_path: [
    '/a 100% "b',
    { value: '/x', not: true },
    { value: specified`/x%n`, any: true, not: true },
  ],
  condition_text: ['x%', { value: '!x', not: true }, specified`%H`],
  condition_string: ['x', { value: 'y', not: true, any: true }],
  condition_pressure: [
    '50%',
    { value: 'user.slice:08.5%/5min', not: true, any: true },
  ],
  condition_boolean: CONDITIONS,
  condition_virtualization: [true, 'container'],
  condition_architecture: ['x86-64'],
  condition_capability: ['CAP_CHOWN'],
  condition_size: [{ is: '>=', than: '1G' }],
  condition_count: [{ is: '>=', than: 2 }],
  condition_version: [{ value: { is: '>=', than: '5.4' }, not: true }],
  limit_count: [5, 'infinity', { soft: 5, hard: 'infinity' }],
  limit_size: [5, '5M', 'infinity', { soft: '1K', hard: '1M' }],
  limit_span: [
    5,
    '5us',
    'infinity',
    { soft: 5, hard: new TimeSpanExpression('1h 30', 3_630_000_000n) },
  ],
  limit_nice: [5, '+5', -5, { soft: '+5', hard: -5 }],
  directories_linked: [
    "a 100% b':c\\d",
    { path: 'x', symlink: 'y z' },
    { path: 'r', readOnly: true },
    { path: specified`%n`, symlink: 's', readOnly: true },
    'b c',
    { path: 'y', symlink: 'z' },
  ],
  directories_configuration: ['a b', { path: 'c', readOnly: true }, 'd'],
  credential_text: [{ id: 'a\nb%z ', id2: ' "x\\' }],
  credential_encrypted: [{ id: new Uint8Array([1]) }],
  namespaces_restricted: [true, false, ['net', 'user'], { deny: ['net'] }],
  namespaces_delegated: [true, false, ['net'], { deny: ['net'] }],
  install_units: ['a\\x2db.target'],
  install_also: ['a\\x2db.service'],
  install_instance: ['main'],
};

void test('a service file has its sections in one order, its keys by name, and a line for each value of a list', () => {
  const text = render({
    Install: { WantedBy: ['default.target'], DefaultInstance: 'main' },
    Service: {
      Type: 'exec',
      ExecStart: [
        [
          '/home/me/bin/worker',
          '--queue',
          specified`%i`,
          '5$ 100%',
          { variable: 'TOKEN' },
        ],
      ],
      ExecStopPost: [
        {
          ignoreFailure: true,
          command: ['/home/me/bin/clean', specified`%t/worker-%i.sock`],
        },
      ],
      Environment: { HOME: '/home/me', RATE: '100%' },
      EnvironmentFile: [{ path: '/home/me/worker.env', ignoreMissing: true }],
      ReadWritePaths: ['/home/me/my data', '/srv'],
      RestartMaxDelaySec: 60,
      StandardOutput: { append: '/home/me/worker.log' },
      UMask: 0o077,
    },
    Unit: {
      Description: specified`Worker %i`,
      After: ['db.service', 'x.socket'],
    },
  });

  assert.equal(
    text,
    `[Unit]
After=db.service x.socket
Description=Worker %i

[Service]
Environment="HOME=/home/me" "RATE=100%%"
EnvironmentFile=-/home/me/worker.env
ExecStart="/home/me/bin/worker" "--queue" "%i" "5$$ 100%%" "\${TOKEN}"
ExecStopPost=-"/home/me/bin/clean" "%t/worker-%i.sock"
ReadWritePaths="/home/me/my data" /srv
RestartMaxDelaySec=60s
StandardOutput=append:/home/me/worker.log
Type=exec
UMask=0077

[Install]
DefaultInstance=main
WantedBy=default.target
`,
  );
});

void test('the order of the keys changes no byte', () => {
  const Unit = { Description: 'a', After: ['b.service'] };

  assert.equal(
    render({ Unit: Object.fromEntries(Object.entries(Unit).toReversed()) }),
    render({ Unit }),
  );
});

void test('the lines of a list with more than one directive stay in its order, at the place of its key', () => {
  assert.equal(
    render({
      Socket: {
        SocketMode: 0o600,
        StandardOutput: 'journal',
        StandardInput: {
          data: [
            { StandardInputText: 'a' },
            { StandardInputData: new Uint8Array([100]) },
            { StandardInputText: 'b' },
          ],
        },
        Listen: [
          { ListenStream: '/run/s' },
          { ListenFIFO: '/run/f' },
          { ListenDatagram: '/run/d' },
          { ListenStream: 80 },
        ],
        KeepAlive: true,
        MaxConnections: 5,
      },
    }),
    `[Socket]
KeepAlive=true
ListenStream=/run/s
ListenFIFO=/run/f
ListenDatagram=/run/d
ListenStream=80
MaxConnections=5
SocketMode=0600
StandardInput=data
StandardInputText=a
StandardInputData=ZA==
StandardInputText=b
StandardOutput=journal
`,
  );
});

/** Of each two keys, systemd reads the first for the second, or a later line of the second changes what the first says. */
const PAIRS: {
  section: keyof typeof SECTIONS;
  first: [key: string, value: unknown];
  second: [key: string, value: unknown];
}[] = [
  {
    section: 'Install',
    first: ['DefaultInstance', 'main'],
    second: ['Also', [specified`x@%i.service`]],
  },
  {
    section: 'Service',
    first: ['TimeoutSec', 5],
    second: ['TimeoutStartSec', 6],
  },
  {
    section: 'Service',
    first: ['TimeoutSec', 5],
    second: ['TimeoutStopSec', 6],
  },
  {
    section: 'Service',
    first: ['CPUSchedulingPolicy', 'fifo'],
    second: ['CPUSchedulingPriority', 5],
  },
  {
    section: 'Service',
    first: ['LoadCredential', ['id']],
    second: ['LoadCredentialEncrypted', ['id']],
  },
  {
    section: 'Service',
    first: ['SetCredential', { id: 'a' }],
    second: ['SetCredentialEncrypted', { id: new Uint8Array([1]) }],
  },
];

void test.each(PAIRS, ({ section, first, second }) =>
  test(`${first[0]} is written before ${second[0]}, also when it is given after it`, () => {
    const text = render({ [section]: Object.fromEntries([second, first]) });

    assert.deepEqual(text.match(/^\w+(?==)/gm), [first[0], second[0]]);
  }),
);

void test('a list or a record with no member gives no line, and a unit with no key is no mask', () => {
  assert.equal(
    render({ Service: { Environment: {}, RootImageOptions: {} } }),
    '[Service]\n',
  );
  assert.equal(render({}), '[Unit]\n');
});

void test('an empty value is written only where it takes everything away', () => {
  assert.equal(
    render({
      Service: {
        AmbientCapabilities: 'none',
        CapabilityBoundingSet: 'none',
        Delegate: [],
      },
    }),
    '[Service]\nAmbientCapabilities=\nCapabilityBoundingSet=\nDelegate=\n',
  );
});

void test('every reset of a section is written before its first value', () => {
  assert.equal(
    render({
      Unit: {
        ConditionHost: ['a'],
        Conditions: { reset: true },
        Documentation: { reset: true, then: ['man:b'] },
      },
      Service: {
        Environment: { reset: 'a variable' },
        StandardInput: {
          reset: true,
          then: { data: [{ StandardInputText: 'a' }] },
        },
        SetCredential: { a: 'b' },
        SetCredentials: { reset: true },
      },
      Socket: {
        Backlog: 5,
        Listen: { reset: true, then: [{ ListenFIFO: '/f' }] },
      },
      Timer: { OnBootSec: [5], Timers: { reset: true } },
    }),
    `[Unit]
ConditionPathExists=
Documentation=
ConditionHost=a
Documentation=man:b

[Service]
SetCredential=
StandardInputData=
Environment="reset=a variable"
SetCredential=a:b
StandardInput=data
StandardInputText=a

[Socket]
ListenStream=
Backlog=5
ListenFIFO=/f

[Timer]
OnCalendar=
OnBootSec=5s
`,
  );
  assert.throws(() => render({ Timer: { OnTuesday: { reset: true } } }), {
    name: 'RangeError',
    message: '[Timer] has no key OnTuesday',
  });
});

void test('no key that only resets a family has the name of a directive', () => {
  const directives = new Set(Object.values(SECTIONS).flatMap(Object.keys));

  assert.deepEqual(
    Object.keys(FAMILY_RESETS).filter((family) => directives.has(family)),
    // It holds the values of its family.
    ['StandardInput'],
  );
});

void test.each(Object.entries(FAMILY_RESETS), ([family, directive]) =>
  test(`${family} in a section that does not have it is a RangeError that names ${family}`, () => {
    const lines = [{ [directive]: '/secret' }];
    const given = Object.entries(SECTIONS)
      .filter(([, keys]) => !Object.hasOwn(keys, directive))
      .flatMap(([section]) =>
        [{ reset: true }, { reset: true, then: lines }, lines, []].map(
          (value) => ({ section, value }),
        ),
      );

    assert.notEqual(given.length, 0);
    for (const { section, value } of given)
      assert.throws(
        () => render({ [section]: { [family]: value } }),
        {
          name: 'RangeError',
          message: `[${section}] has no key ${family}`,
        },
        `${section} ${JSON.stringify(value)}`,
      );
  }),
);

void test.each(
  // systemd ignores a section that begins with "X-". [Target] is no section, though a target is a unit type.
  ['Bogus', 'X-Bogus', 'Target', 'name'].flatMap((name) =>
    [render, renderDropIn].map((write) => ({ name, write })),
  ),
  ({ name, write }) =>
    test(`${name}, which is no section, is a RangeError of ${write.name}() that names it and not its value`, () => {
      for (const keys of [{ A: 'secret' }, {}, undefined])
        assert.throws(
          () => write({ Unit: { Description: 'a' }, [name]: keys }),
          {
            name: 'RangeError',
            message: `systemd has no section [${name}]`,
          },
        );
    }),
);

interface Refused {
  what: string;
  key: string;
  value: unknown;
  section?: keyof typeof SECTIONS;
  /** The key that holds the line of `key`. */
  given?: string;
  /** The other keys of the section. */
  beside?: object;
}
/** For each key that systemd writes for the process that starts the service with no escape, a value with the text. */
const UNESCAPED_VALUES: Record<string, (text: Specified) => unknown> = {
  IPCNamespacePath: (text) => text,
  LoadCredential: (path) => ['a', { id: 'id', path }],
  LoadCredentialEncrypted: (path) => [{ id: 'id', path }],
  LogExtraFields: (text) => ({ A: 'secret', B: text }),
  NetworkNamespacePath: (text) => text,
  PAMName: (text) => text,
  RootVerity: (text) => text,
  StandardError: (truncate) => ({ truncate }),
  StandardInput: (file) => ({ file }),
  StandardOutput: (append) => ({ append }),
  SyslogIdentifier: (text) => text,
  TTYPath: (text) => text,
  TemporaryFileSystem: (path) => ['/a', path, { path, options: 'ro' }],
  UserNamespacePath: (text) => text,
  UtmpIdentifier: (text) => text,
};

/** A value that systemd reads as another one, and does not say so. */
interface Changed {
  section: 'Unit' | 'Service' | 'Socket';
  key: string;
  value: unknown;
  /** The same in a unit file, and what `systemctl show` then has. */
  text: string;
  property: string;
  read: string;
  /** The other version reports it. */
  only?: 259 | 263;
}
const CHANGED: Changed[] = [
  ...(
    [
      ['MemoryMax', 4096.9, '4096.9', '4096'],
      ['LimitFSIZE', { soft: 1.5, hard: 2.5 }, '1.5:2.5', '2'],
      [
        'IOReadBandwidthMax',
        [{ device: '/dev/null', value: 1.5 }],
        '/dev/null 1.5',
        '/dev/null 1',
      ],
      ['StateDirectoryQuota', 1.5, '1.5', '1'],
      // A size with a unit that is above 0 and below one byte.
      ['MemorySwapMax', '0.0001K', '0.0001K', '0'],
      ['MemorySwapMax', '0.0001 K', '0.0001 K', '0'],
      ['LimitFSIZE', { soft: 0, hard: '0.0001K' }, '0:0.0001K', '0'],
      ['StateDirectoryQuota', '0.0001K', '0.0001K', '0'],
      ['CPUAffinity', ['010-011'], '010-011', '8-9'],
      ['AllowedCPUs', ['010-011'], '010-011', '8-9'],
      ['NUMAMask', ['010-011'], '010-011', '8-9'],
      [
        'SocketBindAllow',
        [{ family: 'ipv4', protocol: 'tcp', ports: '010-011' }],
        'ipv4:tcp:010-011',
        'ipv4:tcp8-9',
      ],
      ['IPAddressAllow', ['10.0.0.0/010'], '10.0.0.0/010', '10.0.0.0/8'],
      ['LimitCPU', '0.1us', '0.1us', '0'],
      ['TimerSlackNSec', '0.5ns', '0.5ns', '0'],
    ] as const
  ).map(([key, value, text, read]) => ({
    section: 'Service' as const,
    key,
    value,
    text,
    property: key,
    read,
  })),
  {
    section: 'Service',
    key: 'StateDirectoryQuota',
    value: '010%',
    text: '010%',
    property: 'StateDirectoryQuota',
    read: '8%',
    only: 259,
  },
  {
    section: 'Service',
    key: 'CPUQuota',
    value: '010.5%',
    text: '010.5%',
    property: 'CPUQuotaPerSecUSec',
    read: '85ms',
    only: 259,
  },
  {
    section: 'Service',
    key: 'RestartSec',
    value: '0.0000009s',
    text: '0.0000009s',
    property: 'RestartUSec',
    read: '0',
  },
  {
    section: 'Service',
    key: 'RestartSec',
    value: new TimeSpanExpression('0.5us', 0n),
    text: '0.5us',
    property: 'RestartUSec',
    read: '0',
  },
  // `systemd-analyze timespan` takes each, and more spellings than a plain text has.
  ...(['0.5usec', '0.5 us', '0.4us 0.4us'] as const).map((text) => ({
    section: 'Service' as const,
    key: 'RestartSec',
    value: new TimeSpanExpression(text, 0n),
    text,
    property: 'RestartUSec',
    read: '0',
  })),
  {
    section: 'Service',
    key: 'WatchdogSec',
    value: new TimeSpanExpression('0.5usec', 0n),
    text: '0.5usec',
    property: 'WatchdogUSec',
    read: 'infinity',
  },
  {
    section: 'Service',
    key: 'IODeviceLatencyTargetSec',
    value: [{ device: '/dev/null', value: '0.1us' }],
    text: '/dev/null 0.1us',
    property: 'IODeviceLatencyTargetUSec',
    read: '/dev/null 0',
  },
  ...(
    [
      ['Service', 'TimeoutSec', 'TimeoutStopUSec', 0],
      ['Service', 'TimeoutStartSec', 'TimeoutStartUSec', '0min'],
      ['Service', 'TimeoutStopSec', 'TimeoutStopUSec', '0s'],
      ['Unit', 'JobTimeoutSec', 'JobTimeoutUSec', 0],
      ['Unit', 'JobRunningTimeoutSec', 'JobRunningTimeoutUSec', 0],
    ] as const
  ).map(([section, key, property, value]) => ({
    section,
    key,
    value,
    text: String(value),
    property,
    read: 'infinity',
  })),
  {
    section: 'Socket',
    key: 'ReceiveBuffer',
    value: 1.5,
    text: '1.5',
    property: 'ReceiveBuffer',
    read: '1',
  },
  {
    section: 'Socket',
    key: 'PipeSize',
    value: '0.0001K',
    text: '0.0001K',
    property: 'PipeSize',
    read: '0',
  },
  {
    section: 'Socket',
    key: 'MessageQueueMessageSize',
    value: 16.9,
    text: '16.9',
    property: 'MessageQueueMessageSize',
    read: '16',
    only: 263,
  },
];
/** The same for an address, whose key is a line of `Listen`. */
const CHANGED_ADDRESSES = [
  {
    line: { ListenStream: '127.0.0.1:010' },
    text: 'ListenStream=127.0.0.1:010',
    read: '127.0.0.1:8 (Stream)',
  },
  {
    line: { ListenStream: '[::1]:010' },
    text: 'ListenStream=[::1]:010',
    read: '[::1]:8 (Stream)',
  },
  {
    line: { ListenStream: '[::1]:010%lo' },
    text: 'ListenStream=[::1]:010%%lo',
    read: '[::1]:8%lo (Stream)',
  },
  {
    line: { ListenStream: specified`010` },
    text: 'ListenStream=010',
    read: '[::]:8 (Stream)',
  },
  {
    line: { ListenStream: 'vsock-stream:010:7000' },
    text: 'ListenStream=vsock-stream:010:7000',
    read: 'vsock:8:7000 (Stream)',
  },
  {
    line: { ListenDatagram: 'vsock:010:7000' },
    text: 'ListenDatagram=vsock:010:7000',
    read: 'vsock:8:7000 (Datagram)',
  },
  {
    line: { ListenNetlink: 'route 010' },
    text: 'ListenNetlink=route 010',
    read: 'route 8 (Netlink)',
  },
  ...['vsock-dgram', 'vsock-seqpacket'].map((word) => ({
    line: { ListenStream: specified`${word}:2:7000` },
    text: `ListenStream=${word}:2:7000`,
    read: 'vsock:2:7000 (Stream)',
  })),
  ...['vsock-stream', 'vsock-seqpacket'].map((word) => ({
    line: { ListenDatagram: specified`${word}:2:7000` },
    text: `ListenDatagram=${word}:2:7000`,
    read: 'vsock:2:7000 (Datagram)',
  })),
];

/** What 259 reads as octal, and `systemctl show` gives as a part of the memory or of the tasks of the machine. */
const OCTAL_LIMITS = [
  'MemoryMax',
  'TasksMax',
  'ManagedOOMMemoryPressureLimit',
] as const;
/** The same for a check, and its form with the octal of 100%. That one holds at every pressure, and a machine has the pressure of its host. */
const OCTAL_PRESSURES = (['Memory', 'CPU', 'IO'] as const).flatMap((resource) =>
  (
    [
      ['0120%', '0144%'],
      ['0120%/5min', '0144%/5min'],
      ['system.slice:0120%/1min', 'system.slice:0144%/1min'],
      ['01200‰', '01750‰'],
      ['012000‱', '023420‱'],
      ['system.slice:01200‰/1min', 'system.slice:01750‰/1min'],
    ] as const
  ).map(
    ([value, whole]) => [`Condition${resource}Pressure`, value, whole] as const,
  ),
);

/** "What systemd cannot write" of the design, and what else would say something else than it does. */
const REFUSED: Refused[] = [
  ...[';', '-x', '@x', ':x', '|x', '+x', '!x'].map((name) => ({
    what: `a search for the program ${JSON.stringify(name)}`,
    key: 'ExecStart',
    value: [[{ search: name }]],
  })),
  // systemd 259 runs the program of the first one, and 263 refuses the unit.
  ...[
    [['/opt/secret\uFFFE']],
    [['/bin/true', 'secret\uFFFE']],
    [['/bin/true', specified`secret\uFFFE`]],
    [{ command: ['/bin/true'], argv0: 'secret\uFFFE' }],
    [{ shell: 'plain', script: 'secret\uFFFE' }],
  ].map((value, index) => ({
    what: `command ${index} with a noncharacter, which systemctl then cannot show`,
    key: 'ExecStart',
    value,
  })),
  {
    what: 'a program whose specifiers begin with a prefix',
    key: 'ExecStart',
    value: [[specified`-%h/x`]],
  },
  {
    what: 'an argument with a NUL',
    key: 'ExecStart',
    value: [['/bin/true', 'secret\0']],
  },
  {
    what: 'an argument with half of a surrogate pair',
    key: 'ExecStart',
    value: [['/bin/true', 'secret\uD800']],
  },
  {
    what: 'a variable of a command with no name',
    key: 'ExecStart',
    value: [['/bin/true', { variable: 'A}B' }]],
  },
  ...['Environment', 'LogExtraFields'].map((key) => ({
    what: `a name of ${key} with a "="`,
    key,
    value: { 'A=B': 'secret' },
  })),
  ...['a\nexec-context-umask=0777', 'a\rb', '\n'].map((text) => ({
    what: `a field of the journal with ${JSON.stringify(text)}`,
    key: 'LogExtraFields',
    value: { A: `secret${text}` },
  })),
  ...Object.entries(UNESCAPED_VALUES).flatMap(([key, value]) =>
    [
      specified`/dev/%I`,
      specified`/a%Jb`,
      specified`/%i%P`,
      specified`/%%%f`,
    ].map((text) => ({
      what: `a value of ${key} with ${text.text}`,
      key,
      value: value(text),
    })),
  ),
  ...['"', '\n'].map((character) => ({
    what: `a path to bind with ${JSON.stringify(character)}`,
    key: 'BindPaths',
    value: [`/a${character}b`],
  })),
  {
    what: "the place of a bound path with a '\"'",
    key: 'BindReadOnlyPaths',
    value: [{ source: '/a', destination: '/a"b' }],
  },
  ...['"', "'"].flatMap((quote) => [
    {
      what: `an image with ${quote} in its path`,
      key: 'MountImages',
      value: [{ source: `/a${quote}b`, destination: '/m' }],
    },
    {
      what: `an image with ${quote} in its place`,
      key: 'MountImages',
      value: [{ source: '/a', destination: `/m${quote}b` }],
    },
    {
      what: `an extension image with ${quote} in its path`,
      key: 'ExtensionImages',
      value: [`/a${quote}b`],
    },
  ]),
  ...['a b', ' ro', 'ro ', 'a\tb', 'a\nb', 'a\x01b', 'a\x7Fb', String.raw`a\b`]
    .concat(String.raw`context=a\:b`, 'ro\\', '', 'ro:', ':ro')
    .concat('root:ro:usr:')
    .flatMap((options) => [
      {
        what: `an image with the options ${JSON.stringify(options)}`,
        key: 'MountImages',
        value: [{ source: '/a', destination: '/m', options: { usr: options } }],
      },
      {
        what: `an extension image with the options ${JSON.stringify(options)}`,
        key: 'ExtensionImages',
        value: [{ source: '/a', options: { usr: options } }],
      },
      {
        what: `the options ${JSON.stringify(options)} of the root image`,
        key: 'RootImageOptions',
        value: { usr: options },
      },
    ]),
  ...['ro:nosuid', 'ro:usr:rw', `a"b`, `a'b`].flatMap((options) => [
    {
      what: `an image with the options ${options} of a partition`,
      key: 'MountImages',
      value: [{ source: '/a', destination: '/m', options: { root: options } }],
    },
    {
      what: `an extension image with the options ${options} of a partition`,
      key: 'ExtensionImages',
      value: [{ source: '/a', options: { root: options } }],
    },
  ]),
  ...[{}, { options: {} }].map((options) => ({
    what: `an image with a space at the end of its place and ${JSON.stringify(options)}`,
    key: 'MountImages',
    value: [{ source: '/a', destination: '/m ', ...options }],
  })),
  ...['/a:b', '/a '].map((path) => ({
    what: `the extension image ${JSON.stringify(path)}`,
    key: 'ExtensionImages',
    value: [path],
  })),
  ...['/a:b', String.raw`/a\sb`, String.raw`/a\yb`, '/a\\', '/a ', '/a\t'].map(
    (path) => ({
      what: `the temporary file system ${JSON.stringify(path)}`,
      key: 'TemporaryFileSystem',
      value: [path],
    }),
  ),
  ...['/a:b', String.raw`/a\sb`].map((path) => ({
    what: `the temporary file system ${JSON.stringify(path)} with options`,
    key: 'TemporaryFileSystem',
    value: [{ path, options: 'ro' }],
  })),
  ...(
    [
      'RuntimeDirectory',
      'StateDirectory',
      'CacheDirectory',
      'LogsDirectory',
      'ConfigurationDirectory',
    ] as const
  ).map((key) => ({
    what: `a folder of ${key} with a '"'`,
    key,
    value: ['a"b'],
  })),
  {
    what: "the symlink of a folder with a '\"'",
    key: 'StateDirectory',
    value: [{ path: 'a', symlink: 'a"b' }],
  },
  ...['end\\', 'end\\\\\\'].map((text) => ({
    what: `a raw value that ends in ${text.slice(3)}`,
    key: 'SyslogIdentifier',
    value: text,
  })),
  ...[
    ...['', ' a', 'a ', '\ta', 'a\t'],
    ...['a\nUser=root', 'a\rUser=root', 'a\0b', '\uDC00'],
  ].map((text) => ({
    what: `the raw value ${JSON.stringify(text)}`,
    key: 'SyslogIdentifier',
    value: text,
  })),
  {
    what: 'an empty member of a list of words',
    key: 'ReadWritePaths',
    value: ['/a', ''],
  },
  {
    what: 'a path with a newline between words',
    key: 'ReadWritePaths',
    value: ['/a\nb'],
  },
  {
    what: 'the name of a unit with a space',
    section: 'Unit',
    key: 'After',
    value: ['a b.service'],
  },
  ...['/a b', String.raw`/a\b`].map((path) => ({
    what: `the credential in ${path}`,
    key: 'LoadCredential',
    value: [{ id: 'id', path }],
  })),
  ...['a b', String.raw`a\b`, 'a:b'].map((name) => ({
    what: `a credential with the name ${name}`,
    key: 'SetCredential',
    value: { [name]: 'secret' },
  })),
  ...['a b*', 'a.*:b c', String.raw`a.*:b\c`].map((glob) => ({
    what: `the credentials ${glob} to import`,
    key: 'ImportCredential',
    value: [glob],
  })),
  {
    what: 'input with no byte',
    key: 'StandardInputData',
    given: 'StandardInput',
    value: { data: [{ StandardInputData: new Uint8Array() }] },
  },
  {
    what: 'a text where a list belongs',
    section: 'Unit',
    key: 'After',
    value: 'secret.service',
  },
  {
    what: 'input whose data is no list',
    key: 'StandardInput',
    value: { data: 'secret' },
  },
  {
    what: 'an allowed pattern that begins with "~"',
    key: 'LogFilterPatterns',
    value: ['~x'],
  },
  {
    what: 'an allowed name that begins with "~"',
    key: 'RestrictNetworkInterfaces',
    value: ['~eth0'],
  },
  {
    what: 'two names in one',
    key: 'RestrictNetworkInterfaces',
    value: ['eth0 eth1'],
  },
  ...['!x', '|x'].map((value) => ({
    what: `a check of the text ${value}`,
    section: 'Unit' as const,
    key: 'ConditionHost',
    value: [value],
  })),
  {
    what: 'an attribute with "=" in its name',
    section: 'Socket',
    key: 'XAttrListen',
    value: { 'user.a=b': 'c' },
  },
  {
    what: 'each interface in one name',
    section: 'Socket',
    key: 'BindToDevice',
    value: '*',
  },
  ...[
    { RestartSec: 0, RestartMaxDelaySec: 5 },
    { RestartSec: '1min', RestartMaxDelaySec: 60 },
  ].map(({ RestartSec, ...given }) => ({
    what: `a first delay of ${RestartSec} that no step makes longer`,
    key: 'RestartSec',
    value: RestartSec,
    beside: given,
  })),
  ...['x-systemd.device-bound', 'discard,x-systemd.graceful-option=secret'].map(
    (value, index) => ({
      what: `option list ${index} of a swap with an option of a mount`,
      section: 'Swap' as const,
      key: 'Options',
      value,
    }),
  ),
  ...[0, -1].flatMap((value) =>
    (['MessageQueueMaxMessages', 'MessageQueueMessageSize'] as const).map(
      (key) => ({
        what: `${key} of ${value}`,
        section: 'Socket' as const,
        key,
        value,
      }),
    ),
  ),
  ...CHANGED.map(({ value, ...row }) => ({
    ...row,
    what: `the value ${row.text}, which systemd changes,`,
    value,
  })),
  ...OCTAL_LIMITS.map((key) => ({
    what: `a ${key} of 010%, which 259 reads as octal,`,
    key,
    value: '010%',
  })),
  ...OCTAL_PRESSURES.map(([key, value]) => ({
    what: `the check ${value}, which 259 reads as octal,`,
    section: 'Unit' as const,
    key,
    value: [value],
  })),
  ...[0.5, '0.0001K'].map((than) => ({
    what: `a check for ${than} of memory`,
    section: 'Unit' as const,
    key: 'ConditionMemory',
    value: [{ is: '>=', than }],
  })),
  ...['IPTTL', 'Mark', 'Priority'].map((key) => ({
    what: `a ${key} below -1, which systemd keeps and never applies,`,
    section: 'Socket' as const,
    key,
    value: -5,
  })),
  ...(['Service', 'Socket', 'Mount', 'Swap'] as const).flatMap((section) =>
    [
      ['PrivateNetwork', 'NetworkNamespacePath'] as const,
      ['PrivateIPC', 'IPCNamespacePath'] as const,
    ].map(([key, path]) => ({
      what: `${key} in [${section}] with a ${path}, which wins,`,
      section,
      key,
      value: true,
      beside: { [path]: '/run/secret' },
    })),
  ),
  { what: 'a key of another section', key: 'OnBootSec', value: [5] },
];

void test.each(
  REFUSED,
  ({ what, section = 'Service', key, given, value, beside }) =>
    test(`${what} is a RangeError that names ${key} and not the value`, () => {
      assert.throws(
        () => render({ [section]: { ...beside, [given ?? key]: value } }),
        (error) => {
          assert.ok(error instanceof RangeError, String(error));
          assert.ok(error.message.includes(key), error.message);
          assert.ok(!error.message.includes('secret'), error.message);
          return true;
        },
      );
    }),
);

void test.each(CHANGED_ADDRESSES, ({ line, text }) =>
  test(`${text}, which systemd changes, is a RangeError without the address`, () => {
    assert.throws(
      () => render({ Socket: { Listen: [line] } }),
      (error) =>
        error instanceof RangeError &&
        error.message.startsWith('Listen') &&
        !/010|7000/.test(error.message),
    );
  }),
);

/** What systemd reports, or reads as it is written: each with the text after its `Key=`. */
const TAKEN: {
  section: keyof typeof SECTIONS;
  key: string;
  value: unknown;
  text: string;
}[] = [
  // Without the second "%", systemd reads a specifier in the name and does not say so.
  ...(
    [
      ['LogNamespace', 'a%p', 'a%%p'],
      ['PassEnvironment', ['A%pB'], 'A%%pB'],
      ['Environment', { 'A%p': 'v' }, '"A%%p=v"'],
      ['LogExtraFields', { 'A%B': 'v' }, '"A%%B=v"'],
      ['BindNetworkInterface', 'a%p', 'a%%p'],
      ['UnsetEnvironment', ['A%p=v'], '"A%%p=v"'],
      // systemd expands no specifier here.
      ['RestrictNetworkInterfaces', ['a%p'], 'a%p'],
      ['CPUAffinity', ['007', '08', '0x10'], '007 08 0x10'],
      ['IPAddressAllow', ['2001:010::/32'], '2001:010::/32'],
      ['CPUQuota', '07%', '07%'],
      ['TimerSlackNSec', '0.5us', '0.5us'],
      ['RuntimeMaxSec', 0, '0s'],
      ['MemoryMax', '1.5K', '1.5K'],
      // systemd loses less than one byte.
      ['MemoryMax', '2.3G', '2.3G'],
      ['MemoryMax', '0.3K', '0.3K'],
      ['MemorySwapMax', '0.0K', '0.0K'],
      // One byte, because a unit is 1024.
      ['MemoryMax', '0.00099K', '0.00099K'],
      ['LimitFSIZE', { soft: '0.3K', hard: '1.3K' }, '0.3K:1.3K'],
      ['StateDirectoryQuota', '0.3K', '0.3K'],
      [
        'IOReadBandwidthMax',
        [{ device: '/dev/null', value: '0.3K' }],
        '/dev/null 0.3K',
      ],
      // systemd reports it, though it is below one byte.
      [
        'IOReadBandwidthMax',
        [{ device: '/dev/null', value: '0.0001K' }],
        '/dev/null 0.0001K',
      ],
      ['StateDirectoryQuota', '50.55%', '50.55%'],
      ['RestartSec', new TimeSpanExpression('0 0us', 0n), '0s 0us'],
      ['TimerSlackNSec', new TimeSpanExpression('100nsec', 0n), '100nsec'],
      ['Nice', Number.NaN, 'NaN'],
      ['UMask', -1, '00-1'],
      ['RootImageOptions', { usr: 'ro:root:nosuid' }, 'usr:ro:root:nosuid'],
      [
        'MountImages',
        [
          {
            source: '/a',
            destination: '/m',
            options: { root: 'ro,x=5%', usr: 'nosuid' },
          },
        ],
        '/a:/m:root:ro,x=5%%:usr:nosuid',
      ],
      [
        'ExtensionImages',
        [{ source: '/a', options: { root: 'ro', usr: 'nosuid' } }],
        '/a:root:ro:usr:nosuid',
      ],
    ] as const
  ).map(([key, value, text]) => ({
    section: 'Service' as const,
    key,
    value,
    text,
  })),
  { section: 'Unit', key: 'Tags', value: ['a%p'], text: 'a%%p' },
  { section: 'Socket', key: 'BindToDevice', value: 'a%p', text: 'a%%p' },
  {
    section: 'Unit',
    key: 'ConditionMemoryPressure',
    value: ['user.slice:08%/5min'],
    text: 'user.slice:08%%/5min',
  },
  {
    section: 'Unit',
    key: 'ConditionMemoryPressure',
    value: ['1200‰'],
    text: '1200‰',
  },
  { section: 'Socket', key: 'Mark', value: 0, text: '0' },
  {
    section: 'Socket',
    key: 'ListenStream',
    value: '/run/%h',
    text: '/run/%%h',
  },
  // The word is equal to the type of the key.
  {
    section: 'Socket',
    key: 'ListenStream',
    value: specified`vsock-stream:2:80`,
    text: 'vsock-stream:2:80',
  },
  {
    section: 'Socket',
    key: 'ListenDatagram',
    value: specified`vsock-dgram:2:80`,
    text: 'vsock-dgram:2:80',
  },
  // systemd's own "not set".
  ...['IPTTL', 'Mark', 'Priority'].map((key) => ({
    section: 'Socket' as const,
    key,
    value: -1,
    text: '-1',
  })),
  // The manual says that 0 turns this timeout off.
  { section: 'Socket', key: 'TimeoutSec', value: 0, text: '0s' },
];

void test.each(TAKEN, ({ section, key, value, text }) =>
  test(`${key}=${text} is written, because systemd takes or reports it`, () => {
    assert.equal(
      render({ [section]: { [key]: value } }),
      `[${section}]\n${key}=${text}\n`,
    );
  }),
);

void test.each(['[2001:010::1]:80', '/run/a:010', '@a:010'], (address) =>
  test(`the address ${address} is written, because its "010" is no number of systemd`, () => {
    assert.equal(
      render({ Socket: { Listen: [{ ListenStream: address }] } }),
      `[Socket]\nListenStream=${address}\n`,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} changes each value that the renderer refuses for it, without a word`, async (t) => {
    // Arrange
    const cases = [
      ...CHANGED.filter(
        ({ only }) => only === undefined || only === distribution.release,
      ).map(({ section, key, text, property, read }) => ({
        type: section === 'Socket' ? 'socket' : 'service',
        text: `[${section}]\n${key}=${text}\n${section === 'Socket' ? 'ListenStream=/run/a\n' : '[Service]\nExecStart=/bin/true\n'}`,
        property,
        read,
      })),
      ...CHANGED_ADDRESSES.map(({ text, read }) => ({
        type: 'socket',
        text: `[Socket]\n${text}\n`,
        property: 'Listen',
        read,
      })),
    ].map((row, index) => ({ ...row, name: `c${index}.${row.type}` }));
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [
      ...cases,
      ...cases
        .filter(({ type }) => type === 'socket')
        .map(({ name }) => ({
          name: name.replace('.socket', '.service'),
          text: '[Service]\nExecStart=/bin/true\n',
        })),
    ]);

    // Act
    const answers = await verdicts(machine, cases);
    const { exitCode, stdout, output } = await machine.exec({
      Cmd: [
        'sh',
        '-ec',
        'while [ $# -gt 0 ]; do systemctl show --value -p "$2" -- "$1"; shift 2; done',
        'sh',
        ...cases.flatMap(({ name, property }) => [name, property]),
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(exitCode, 0, output);
    const read = stdout.trimEnd().split('\n');
    assert.deepEqual(
      cases.map(({ text }, index) => ({
        text,
        says: answers[index]?.says,
        read: read[index],
      })),
      cases.map(({ text, read: wanted }) => ({ text, says: [], read: wanted })),
    );
  }),
);

void test('the renderer refuses the specifiers in each key of the generated list, and writes the escaped name there', () => {
  const values = Object.fromEntries(
    Object.entries(UNESCAPED_VALUES).map(([key, value]) => [
      key,
      value(specified`/%i%j%n%N%p%%I${'%f'}`),
    ]),
  );

  assert.deepEqual(new Set(Object.keys(UNESCAPED_VALUES)), UNESCAPED);
  assert.equal(
    render({ Service: values }).match(/\/%i%j%n%N%p%%I%%f/g)?.length,
    Object.keys(UNESCAPED_VALUES).length + 1,
  );
});

/** What systemd gives back as it was, though it needs an escape or looks wrong. */
void test('a value with a sign of its key is written so that systemd reads it as it is', () => {
  assert.equal(
    render({
      Service: {
        EnvironmentFile: [
          String.raw`/a[1]*?\b%`,
          { path: '/end\\', ignoreMissing: true },
          specified`%h/*`,
        ],
        ExecStart: [
          [{ search: '$foo' }, 'a'],
          [{ search: 'a$foo' }, 'a'],
        ],
        ImportCredential: ['*', 'a%*:b%*', 'a:'],
        LogExtraFields: {
          A1_: ' a"\t\uFFFE%',
          B: '',
          C: specified`%i %n %%I${'%f'}`,
        },
        SetCredential: { '~a"\'*[%': 'b' },
        StandardError: 'fd:',
        StandardInput: 'fd:a%n b',
        StandardOutput: 'fd:c%n',
        SupplementaryGroups: ['0', 'a b', '4294967294', specified`%i`],
      },
    }),
    String.raw`[Service]
EnvironmentFile=/a\[1]\*\?\\b%%
EnvironmentFile=-/end\\
EnvironmentFile=%h/\*
ExecStart=@"$foo" "$$foo" "a"
ExecStart="a$foo" "a"
ImportCredential=*
ImportCredential=a%%*:b%*
ImportCredential=a:
LogExtraFields="A1_= a\"\t\xef\xbf\xbe%%" "B=" "C=%i %n %%I%%f"
SetCredential=~a"'*[%%:b
StandardError=fd:
StandardInput=fd:a%%n b
StandardOutput=fd:c%%n
SupplementaryGroups=0 a\ b 4294967294 %i
`,
  );
});

/** The unit types that have a file, each with the sections that the manager reads in it. */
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

void test('systemd 263 takes the text of each key, for values of its type', async (t) => {
  // Arrange
  const units = UNIT_FILES.flatMap(([section, type]) =>
    Object.entries(SECTIONS[section])
      // The name of a slice gives its parent, so no other one is right there.
      .filter(([key]) => section !== 'Slice' || key !== 'Slice')
      .flatMap(([key, kind]) =>
        ('join' in KINDS[kind] ? [VALUES[kind]] : VALUES[kind]).map(
          (value) => ({ type, text: render({ [section]: { [key]: value } }) }),
        ),
      ),
  ).map(({ type, text }, index) => ({ file: `v${index}.${type}`, text }));
  await using machine = await startMachine(DEBIAN, t.signal);
  await machine.writeFiles(
    units.map(({ file, text }) => ({
      path: `/units/${file}`,
      data: text,
      mode: 0o644,
    })),
  );

  // Act
  const { output } = await machine.exec({
    Cmd: ['sh', '-c', 'cd /units && systemd-analyze --man=no verify ./*'],
    ...ROOT,
  });

  // Assert
  const texts = new Map(units.map(({ file, text }) => [file, text]));
  assert.deepEqual(
    Array.from(
      output.matchAll(
        /([^/\s]+):\d+: (.*(?:ignoring|Invalid|Failed|Unknown).*)/g,
      ),
      ([, file, message]) => ({ text: texts.get(file ?? ''), message }),
    ),
    [],
  );
});

/** A reset of these leaves something else than a unit that never had the key. */
const NO_DEFAULT = new Set([
  // Three of `Refilled` in drop-in-file.ts, where a reset needs a value after it. `systemctl show` cannot tell the loss of the others: see drop-in-file.test.ts.
  'CapabilityBoundingSet',
  'Delegate',
  'StandardInput',
  // systemd shows a quota that is off in another way.
  'StateDirectoryQuota',
  'CacheDirectoryQuota',
  'LogsDirectoryQuota',
  // An empty list stays an allow list until the next line.
  'RestrictNetworkInterfaces',
  // The unit without the key has one too, because systemd refuses a unit with none.
  'ExecStart',
]);
/** The sections of a unit of each type. A path with nothing to watch and a mount with no source do not load, but systemd shows their keys. With one of them here, the reset of `PathChanged` would take it away too. */
const BASES: Record<string, Record<string, object>> = {
  service: { Service: { Type: 'oneshot', ExecStart: [['/bin/true']] } },
  socket: {
    Socket: { Listen: [{ ListenStream: '/run/base' }], Service: 'a.service' },
  },
  mount: { Mount: {} },
  automount: { Automount: {} },
  swap: { Swap: {} },
  path: { Path: {} },
  timer: { Timer: { OnClockChange: true } },
  slice: { Slice: {} },
};
/** In the machine: prints what is left of each value after a drop-in. A case has three units: `n` with no value, `v` with the value, and `r` with the value and a drop-in. */
const COMPARE = String.raw`
  const { execFileSync } = require('node:child_process');
  const cases = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const own = /^(?:Id|Names|FragmentPath|DropInPaths|InvocationID|NeedDaemonReload|\w*Timestamp\w*|\w*(?:Current|Peak|Available|NSec)|Effective\w*)=/;
  const settings = (text) => text.trim().split('\n').filter((line) => !own.test(line))
    .map((line) => line.replaceAll(/[nvr](?=\d{4}\b)/g, '').split(/[= ]/).toSorted().join(' ')).join('\n');
  for (let at = 0; at < cases.length; at += 50) {
    const some = cases.slice(at, at + 50);
    const names = some.flatMap(({ type, stem }) => ['n', 'v', 'r'].map((kind) => kind + stem + '.' + type));
    const texts = execFileSync('systemctl', ['show', '--all', '--', ...names], { encoding: 'utf8', maxBuffer: 2 ** 28 }).split('\n\n');
    some.forEach(({ stem }, index) => {
      const [none, value, left] = texts.slice(index * 3, index * 3 + 3).map(settings);
      console.log(stem, none === value ? 'hidden' : left === none ? 'reset' : left === value ? 'kept' : 'other');
    });
  }
`;
/** The address of the socket for each key that has no effect with the one in `BASES`. */
const ADDRESSES: Record<string, object> = {
  MessageQueueMaxMessages: { ListenMessageQueue: '/base' },
  MessageQueueMessageSize: { ListenMessageQueue: '/base' },
  PipeSize: { ListenFIFO: '/run/base' },
  SocketProtocol: { ListenStream: 80 },
  Writable: { ListenSpecial: '/dev/null' },
};
/** The keys whose reset `COMPARE` cannot see on each release, because a unit with the value looks there like one without it. */
const HIDDEN = [
  // `systemctl show` prints `Conditions=[unprintable]` and `Asserts=[unprintable]`, with one and with none.
  ...Object.keys(SECTIONS.Unit).filter((key) =>
    /^(?:Condition|Assert)/.test(key),
  ),
  // It prints `[unprintable]` for these too.
  'LoadCredential',
  'LoadCredentialEncrypted',
  'NFTSet',
  'SetCredential',
  'SetCredentialEncrypted',
  'TTYColumns',
  'TTYRows',
  // It has no line for this one.
  'SELinuxContextFromNet',
  // The one value in `VALUES` is the default of systemd.
  'CollectMode',
  'IOSchedulingPriority',
  'KeyringMode',
  'OOMPolicy',
  'OnFailureJobMode',
  'SyslogFacility',
  'SyslogLevel',
  // `own` in `COMPARE` leaves out the names with `NSec` and `Timestamp`.
  'TimerSlackNSec',
  'Timestamping',
];
const HIDDEN_ON_259 = [
  // systemd 259 does not know these.
  'ActivatingConcurrencyMax',
  'BindNetworkInterface',
  'CPUPressureThresholdSec',
  'CPUPressureWatch',
  'CPUSetPartition',
  'IOPressureThresholdSec',
  'IOPressureWatch',
  'IOUringFilter',
  'LUOSession',
  'MemoryTHP',
  'OOMRules',
  'RefreshOnReload',
  'RestartRandomizedDelaySec',
  'RootMStack',
  'Tags',
  'XAttrAccept',
  'XAttrEntryPoint',
  'XAttrListen',
  // The machine of 259 refuses the time zone in the value.
  'OnCalendar',
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} resets each key that has a reset, and ignores the empty value of each other one`, async (t) => {
    // Arrange
    const hidden =
      distribution.release === 259 ? [...HIDDEN, ...HIDDEN_ON_259] : HIDDEN;
    const kept = new Set<Kind>(KEPT_KINDS);
    // systemd 259 ignores `SocketProtocol=` too.
    if (distribution.release === 259) kept.add('socket_protocol');
    const seen = new Set(NO_DEFAULT);
    const cases = UNIT_FILES.flatMap(([section, type]) =>
      Object.entries(SECTIONS[section]).flatMap(([key, kind]) => {
        // A key that several types have is the same in each. The lines of `Listen` have a test in drop-in-file.test.ts.
        if (
          BASES[type] === undefined ||
          seen.has(key) ||
          kind.startsWith('listen_')
        )
          return [];
        seen.add(key);
        return ('join' in KINDS[kind] ? [VALUES[kind]] : VALUES[kind]).map(
          (value) => ({ section, type, key, kind, value }),
        );
      }),
    ).map((row, index) => ({ ...row, stem: String(index).padStart(4, '0') }));
    const files = cases.flatMap(({ section, type, key, kind, value, stem }) => {
      const usual = BASES[type] ?? {};
      const address = ADDRESSES[key];
      const base =
        address === undefined
          ? usual
          : { ...usual, [section]: { ...usual[section], Listen: [address] } };
      const given = render({
        ...base,
        [section]: { ...base[section], [key]: value },
      });
      return [
        { name: `n${stem}.${type}`, text: render(base) },
        { name: `v${stem}.${type}`, text: given },
        { name: `r${stem}.${type}`, text: given },
        {
          name: `r${stem}.${type}.d/1.conf`,
          text: kept.has(kind)
            ? `[${section}]\n${key}=\n`
            : render({ [section]: { [key]: { reset: true } } }),
        },
      ];
    });
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const { exitCode, stdout, output } = await machine.exec(
      { Cmd: ['node', '-e', COMPARE], ...ROOT },
      {
        stdin: JSON.stringify(cases.map(({ type, stem }) => ({ type, stem }))),
      },
    );

    // Assert
    assert.equal(exitCode, 0, output);
    const answers = stdout.trim().split('\n');
    assert.equal(answers.length, cases.length);
    const keys = new Set(cases.map(({ key }) => key));
    const shown = new Set(
      cases
        .filter((_, index) => answers[index]?.endsWith('hidden') !== true)
        .map(({ key }) => key),
    );
    assert.deepEqual([...keys.difference(shown)].toSorted(), hidden.toSorted());
    assert.deepEqual(
      cases
        .map(({ key, kind, stem }, index) => ({
          key,
          answer: answers[index],
          expected: `${stem} ${kept.has(kind) ? 'kept' : 'reset'}`,
        }))
        .filter(
          ({ answer, expected }) =>
            answer !== expected && answer?.endsWith('hidden') !== true,
        ),
      [],
    );
  }),
);

/** Signs that a parser of systemd splits, unquotes, unescapes, expands or takes for its own, one in each text, so the refusal of one hides no other. */
const SIGNS = [
  ...[' ', '\t', '\n', '"', "'", '\\', '%h', '%%', '%', '$', ':', ';'].map(
    (sign) => `a${sign}b`,
  ),
  ...[',', '#', '=', '*', '{', 'é'].map((sign) => `a${sign}b`),
  ...['~a', '-a', '+a', '!a', '|a', '@a'],
  ...['a%', 'a:', 'a\\', '"a"', String.raw`a\x41`, 'a.'],
];
/** For each kind whose values are texts of the caller, the values with such a text at each place that a value has for one. */
const SIGNED: {
  readonly [K in Kind]?: (text: string) => readonly KindValues[K][];
} = {
  bind_paths: (text) => [
    `/${text}`,
    { source: `/${text}`, destination: '/m' },
    { source: '/a', destination: `/${text}`, recursive: false },
  ],
  bpf_foreign_program: (text) => [{ type: 'egress', path: `/${text}` }],
  cgroup_nft_set: (text) => [
    { source: 'cgroup', family: 'inet', table: text, set: 's' },
  ],
  colon_separated_paths: (text) => [`/${text}`],
  condition_string: (text) => [text],
  condition_text: (text) => [text, { value: text, not: true }],
  credential_text: (text) => [{ a: text }, { [text]: 'b' }],
  delegate_subgroup: (text) => [text],
  device_allow: (text) => [{ device: `/dev/${text}`, access: 'r' }],
  directories_configuration: (text) => [text],
  directories_linked: (text) => [
    text,
    { path: text, symlink: 's' },
    { path: 'p', symlink: text, readOnly: true },
  ],
  documentation: (text) => [`file:/${text}`],
  environ: (text) => [{ A: text }, { [text]: 'b' }],
  exec: (text) => [
    [`/bin/${text}`],
    [{ search: text }],
    ['/bin/a', text],
    { command: ['/bin/a'], argv0: text },
    { shell: 'plain', script: text },
  ],
  exec_apparmor_profile: (text) => [text],
  exec_input: (text) => [
    `fd:${text}`,
    { file: `/${text}` },
    { data: [{ StandardInputText: text }] },
  ],
  exec_output: (text) => [`fd:${text}`, { append: `/${text}` }],
  exec_root_hash: (text) => [`/${text}`],
  exec_root_hash_sig: (text) => [`/${text}`],
  exec_selinux_context: (text) => [text],
  exec_smack_process_label: (text) => [text],
  fdname: (text) => [text],
  image_policy: (text) => [text],
  import_credential: (text) => [text, `a.*:${text}`],
  io_device_latency: (text) => [{ device: `/dev/${text}`, value: '1s' }],
  io_device_weight: (text) => [{ device: `/dev/${text}`, value: 100 }],
  io_limit: (text) => [{ device: `/dev/${text}`, value: '1M' }],
  io_uring_filter: (text) => [[text, 'nop']],
  ip_filter_bpf_progs: (text) => [`/${text}`],
  load_credential: (text) => [text, { id: 'a', path: `/${text}` }],
  log_extra_fields: (text) => [{ A: text }, { [text]: 'b' }],
  log_filter_patterns: (text) => [[text], { deny: [text] }],
  log_namespace: (text) => [text],
  luo_sessions: (text) => [text],
  managed_oom_rules: (text) => [text],
  namespace_path_strv: (text) => [
    `/${text}`,
    { path: `/${text}`, ignoreMissing: true, inRoot: true },
  ],
  open_file: (text) => [
    { path: `/${text}` },
    { path: '/a', name: text },
    { path: `/${text}`, name: text, graceful: true },
  ],
  pass_environ: (text) => [text],
  pid_file: (text) => [`/${text}`],
  protect_hostname: (text) => [{ mode: 'yes', hostname: text }],
  reboot_parameter: (text) => [text],
  restrict_network_interfaces: (text) => [['eth0', text]],
  string: (text) => [text],
  tags: (text) => [text],
  temporary_filesystems: (text) => [`/${text}`, { path: '/a', options: text }],
  unit_condition_path: (text) => [`/${text}`],
  unit_description: (text) => [text],
  unit_env_file: (text) => [
    `/${text}`,
    { path: `/${text}`, ignoreMissing: true },
  ],
  unit_mounts_for: (text) => [`/${text}`],
  unit_path_printf: (text) => [`/${text}`],
  unit_path_strv_printf: (text) => [`/${text}`],
  unit_string_printf: (text) => [text],
  unset_environ: (text) => [text],
  user_group_compat: (text) => [text],
  user_group_strv_compat: (text) => [text],
  working_directory: (text) => [`/${text}`],
};
/** systemd loses each value of these at a reload, so none compiles in a transient service: see `TransientService`. */
const UNREAD = [
  'NUMAPolicy',
  'SetCredentialEncrypted',
  'CPUPressureThresholdSec',
  'IOPressureThresholdSec',
  'MemoryPressureThresholdSec',
];
/** systemd 259 writes no path and no option of an image, so `assignments()` refuses each value of these. */
const REFUSED_WHOLE = ['ExtensionImages', 'MountImages', 'RootImageOptions'];

function hasSpecified(value: unknown): boolean {
  return (
    value instanceof Specified ||
    (typeof value === 'object' &&
      value !== null &&
      Object.values(value).some(hasSpecified))
  );
}

/** One start of a transient service, or none for a value that `assignments()` refuses: another test is about those. */
function transientCase(
  section: 'Unit' | 'Service',
  key: string,
  members: 'one' | 'all',
  given: object,
) {
  const Unit = { Description: 'a', ...(section === 'Unit' && given) };
  const Service = section === 'Service' ? given : {};
  try {
    return [
      {
        key,
        members,
        assignments: [
          ...assignments('Unit', Unit),
          ...assignments('Service', Service),
        ],
        text: render({
          Unit,
          Service: { ExecStart: [['/bin/true']], ...Service },
        }),
      },
    ];
  } catch (error) {
    if (error instanceof RangeError) return [];
    throw error;
  }
}

/** Each key of [Unit] and [Service] with the values of its kind, as a unit file and as assignments. A key with a list has each value alone, and then its usual values in one list. The signs come once for each kind. `usual` marks the cases from `VALUES`: systemd refuses some texts with a sign by its own rules. */
function transientCases() {
  const seen = new Set<Kind>();
  return (['Unit', 'Service'] as const).flatMap((section) =>
    Object.entries(SECTIONS[section])
      // systemd-run makes `ExecStart` from its own arguments.
      .filter(([key]) => key !== 'ExecStart' && !UNREAD.includes(key))
      .flatMap(([key, kind]) => {
        const values: readonly unknown[] = VALUES[kind];
        const one = values.filter((value) => !hasSpecified(value));
        const texts = seen.has(kind) ? ['a'] : ['a', ...SIGNS];
        const signed = texts.flatMap(
          (text): readonly unknown[] => SIGNED[kind]?.(text) ?? [],
        );
        seen.add(kind);
        const alone = (value: unknown) => {
          if (kind.startsWith('exec_input_'))
            return transientCase(section, key, 'one', {
              StandardInput: { data: [{ [key]: value }] },
            });
          return transientCase(section, key, 'one', {
            [key]: 'join' in KINDS[kind] ? [value] : value,
          });
        };
        const list =
          'join' in KINDS[kind]
            ? one.filter((value) => alone(value).length > 0)
            : [];
        return [
          ...[
            ...one.flatMap(alone),
            ...(list.length > 1
              ? transientCase(section, key, 'all', { [key]: list })
              : []),
          ].map((row) => ({ ...row, usual: true })),
          ...signed.flatMap(alone).map((row) => ({ ...row, usual: false })),
        ];
      }),
  );
}

/** Each start costs ten runs of a program, so all the keys in one test came over the time limit of a test on a machine with 4 cores. */
const PARTS = 8;
/** The one list of the parts, so the test that no key is missing covers the parts that the machines run. */
const PART_NUMBERS = Array.from({ length: PARTS }, (_, index) => index + 1);

/** Each `PARTS`th key, from the key `part` on, with all its starts. */
function partOfKeys(part: number) {
  const cases = transientCases();
  const keys = [...new Set(cases.map(({ key }) => key))].filter(
    (_, index) => index % PARTS === part - 1,
  );
  return { keys, cases: cases.filter(({ key }) => keys.includes(key)) };
}

/** The keys that `systemd-run` of 263 does not know: "Unknown assignment". */
const NO_ASSIGNMENT = [
  'NonBlocking',
  'OnSuccessJobMode',
  'Sockets',
  'StartupMemoryHigh',
  'StartupMemoryLow',
  'StartupMemoryMax',
  'StartupMemorySwapMax',
  'StartupMemoryZSwapMax',
  'TimeoutCleanSec',
];
/** The same for 259, which has some of these keys in no unit file either. */
const NO_ASSIGNMENT_259 = [
  ...NO_ASSIGNMENT,
  'AssertFraction',
  'AssertMachineTag',
  'AssertPathIsSocket',
  'BindNetworkInterface',
  'CPUPressureWatch',
  'CPUSetPartition',
  'ConditionFraction',
  'ConditionMachineTag',
  'ConditionPathIsSocket',
  'IOPressureWatch',
  'IOUringFilter',
  // "Cannot set property JobTimeoutUSec, or unknown property."
  'JobTimeoutSec',
  'LUOSession',
  'MemoryTHP',
  'OOMRules',
  'RefreshOnReload',
  'RestartRandomizedDelaySec',
  'RootMStack',
  'Tags',
];

/** The usual values of the other keys that 259 does not know. */
const NO_VALUE_259 = [
  { key: 'RestrictAddressFamilies', given: 'RestrictAddressFamilies=none' },
  { key: 'StandardInput', given: 'StandardInput=tty-graceful' },
];

/** In the machine: starts each case from a unit file and from `systemd-run`, and prints what differs between the properties of the two on the bus, before and after a reload. */
const COMPARE_ASSIGNED = String.raw`
  const { execFile } = require('node:child_process');
  const { readFileSync, rmSync, writeFileSync } = require('node:fs');
  const run = (program, ...args) => new Promise((resolve, reject) =>
    execFile(program, args, { encoding: 'utf8', maxBuffer: 2 ** 28 }, (error, stdout, stderr) =>
      error === null ? resolve(stdout) : reject(new Error(stderr))));
  const call = async (path, name, member, ...args) =>
    JSON.parse(await run('busctl', 'call', '--json=short', 'org.freedesktop.systemd1', path, name, member, ...args)).data[0];
  // What differs for each unit, and what the timer of the second one adds.
  const own = /^(?:Id|Names|FragmentPath|InvocationID|Transient|TriggeredBy|UnitFile\w+|NeedDaemonReload|\w*Timestamp\w*|\w*(?:Current|Peak|Available)|CanStart|SourcePath)$/;
  // systemd keeps no order for After and its kind, and for the addresses, turns the one of DeviceAllow around at a reload, and can write a port twice.
  const text = (name, data, stem) => JSON.stringify(
    Array.isArray(data) && (/^(?:IPAddress|SocketBind|DeviceAllow)/.test(name) || data.every((one) => typeof one === 'string'))
      ? [...new Set(data.filter((one) => one !== stem + '.timer').map((one) => JSON.stringify(one)))].toSorted()
      : data);
  const properties = async ({ stem, key }) => {
    const path = await call('/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'LoadUnit', 's', stem + '.service');
    const types = await Promise.all(['Unit', 'Service'].map((type) => call(path, 'org.freedesktop.DBus.Properties', 'GetAll', 's', 'org.freedesktop.systemd1.' + type)));
    return new Map(types.flatMap(Object.entries)
      .filter(([name]) => name === key || !own.test(name))
      .map(([name, { data }]) => [name, text(name, data, stem)]));
  };
  const cases = JSON.parse(readFileSync(0, 'utf8')).map((row, index) => ({ ...row, stem: 'case' + index }));
  const each = async (work) => {
    const answers = [];
    const queue = cases.entries();
    await Promise.all(Array.from({ length: 16 }, async () => {
      for (const [index, row] of queue) answers[index] = await work(row);
    }));
    return answers;
  };
  const file = ({ stem }) => '/run/systemd/system/' + stem + '.service';
  (async () => {
    for (const row of cases) writeFileSync(file(row), row.text);
    await run('systemctl', 'daemon-reload');
    const wanted = await each(properties);
    for (const row of cases) rmSync(file(row));
    await run('systemctl', 'daemon-reload');
    const refused = await each(({ stem, assignments }) =>
      run('systemd-run', '--no-ask-password', '--on-active=20h', '--unit=' + stem + '.service', ...assignments.map((one) => '--property=' + one), '--', '/bin/true')
        .then(() => false, () => true));
    const taken = await each(properties);
    await run('systemctl', 'daemon-reload');
    const kept = await each(properties);
    console.log(JSON.stringify(cases.map((_, index) => {
      const differs = (from) => Array.from(wanted[index]).filter(([name, value]) => from.get(name) !== value).map(([name]) => name);
      return refused[index] ? 'refused' : { differs: differs(taken[index]), afterReload: differs(kept[index]) };
    })));
  })();
`;

void test.each(
  [
    { distribution: DEBIAN, unknown: NO_ASSIGNMENT, refused: [] },
    {
      distribution: UBUNTU,
      unknown: NO_ASSIGNMENT_259,
      refused: NO_VALUE_259,
    },
  ].flatMap((row) => PART_NUMBERS.map((part) => ({ ...row, part }))),
  ({ distribution, unknown, refused, part }) =>
    test(`systemd ${distribution.release} reads each key of [Unit] and [Service] from an assignment as from a unit file, and keeps it over a reload, keys ${part}, ${part + PARTS}, ${part + 2 * PARTS} and on`, async (t) => {
      // Arrange
      const { keys, cases } = partOfKeys(part);
      await using machine = await startMachine(distribution, t.signal);

      // Act
      const { exitCode, stdout, output } = await machine.exec(
        { Cmd: ['node', '-e', COMPARE_ASSIGNED], ...ROOT },
        { stdin: JSON.stringify(cases) },
      );

      // Assert
      assert.equal(exitCode, 0, output);
      const answers = z
        .array(
          z.union([
            z.literal('refused'),
            z.object({
              differs: z.array(z.string()),
              afterReload: z.array(z.string()),
            }),
          ]),
        )
        .parse(JSON.parse(stdout));
      assert.equal(answers.length, cases.length);
      // systemd-run names a value that it refuses. A key with no value that it takes, or with no list, is a mistake of `assignments()`.
      const taken = new Set(
        cases.flatMap(({ key, members }, index) =>
          answers[index] === 'refused' ? [] : [`${key} ${members}`],
        ),
      );
      assert.deepEqual(
        new Set(
          cases.flatMap(({ key, members }) =>
            taken.has(`${key} ${members}`) ? [] : [key],
          ),
        ),
        new Set(unknown.filter((key) => keys.includes(key))),
      );
      assert.deepEqual(
        cases
          .flatMap(({ key, usual, assignments: given }, index) =>
            usual && answers[index] === 'refused' && !unknown.includes(key)
              ? given.filter((one) => one.startsWith(`${key}=`))
              : [],
          )
          .toSorted(),
        refused
          .filter(({ key }) => keys.includes(key))
          .map(({ given }) => given),
      );
      assert.deepEqual(
        cases.flatMap(({ assignments: given }, index) => {
          const answer = answers[index];
          if (answer === undefined || answer === 'refused') return [];
          // Until the reload, a deny list also has the bits of capabilities that the kernel does not have.
          const differs = answer.differs.filter(
            (name) => !/Capabilit/.test(name),
          );
          return differs.length + answer.afterReload.length === 0
            ? []
            : [{ given, differs, afterReload: answer.afterReload }];
        }),
        [],
      );
    }),
);

void test('assignments() takes a value of each key of [Unit] and [Service] that a transient service can have, but of the keys with an image', () => {
  const taken = new Set(transientCases().map(({ key }) => key));

  assert.deepEqual(
    [...Object.keys(SECTIONS.Unit), ...Object.keys(SECTIONS.Service)]
      .filter((key) => key !== 'ExecStart' && !UNREAD.includes(key))
      .filter((key) => !taken.has(key))
      .toSorted(),
    REFUSED_WHOLE,
  );
});

void test('the parts of the keys have each start of a transient service once, and each key that a systemd does not know', () => {
  const cases = transientCases();
  const parts = PART_NUMBERS.map((part) => partOfKeys(part));
  const keys = parts.flatMap((part) => part.keys);

  assert.deepEqual(
    keys.toSorted(),
    [...new Set(cases.map(({ key }) => key))].toSorted(),
  );
  const starts = (all: typeof cases) => all.map(({ text }) => text).toSorted();
  assert.deepEqual(starts(parts.flatMap((part) => part.cases)), starts(cases));
  assert.deepEqual(
    [...NO_ASSIGNMENT_259, ...NO_VALUE_259.map(({ key }) => key)].filter(
      (key) => !keys.includes(key),
    ),
    [],
  );
});

/** Each with something that a line of a unit file, a word, a variable or a specifier would take for its own. */
const HARD = [
  '',
  'a b',
  'two  spaces',
  ' lead',
  'trail ',
  '\t',
  'tab\tin',
  'new\nline',
  'car\rriage',
  '"',
  "'",
  `both"'q`,
  '\\',
  String.raw`back\slash`,
  'end\\',
  'end\\\\',
  String.raw`\n`,
  String.raw`\x41`,
  '%',
  '%h',
  '100%',
  '%%',
  '$',
  '$HOME',
  '${HOME}',
  '$$',
  'a$b',
  '5$',
  ';',
  'a;b',
  '#',
  '#x',
  '|x',
  '!x',
  '-x',
  '@x',
  ':x',
  '+x',
  '~x',
  '=',
  'A=b',
  '*',
  '[a]',
  'عربي',
  'é😀',
  '\u0085',
  '\u00A0',
  '\u0001\u001F\u007F',
  '\uFEFFbom',
  'x'.repeat(100_000),
];

/** Prints what systemd gave it: its words, the variables E0, E1 and so on, its stdin and its credentials. */
const DUMP = `
  import { readdirSync, readFileSync } from 'node:fs';
  const { CREDENTIALS_DIRECTORY: folder, READ_STDIN: stdin } = process.env;
  console.log(JSON.stringify({
    argv0: process.argv0,
    args: process.argv.slice(2),
    env: Object.entries(process.env)
      .filter(([name]) => /^E\\d+$/.test(name))
      .sort(([a], [b]) => a.slice(1) - b.slice(1))
      .map(([, value]) => value),
    stdin: stdin && readFileSync(0, 'utf8'),
    credentials: folder && Object.fromEntries(
      readdirSync(folder).map((name) => [name, readFileSync(folder + '/' + name, 'utf8')]),
    ),
  }));
`;

const CREDENTIAL = `per%cent"'*[]=;#$~,`;

/** Each a file of variables, and another one that its path matches as a wildcard. */
const WILDCARDS = [
  ['/srv/x[1].env', '/srv/x1.env'],
  [String.raw`/srv/a\b.env`, '/srv/ab.env'],
  ['/srv/s*r.env', '/srv/szr.env'],
  ['/srv/q?r.env', '/srv/qzr.env'],
  ['/srv/end\\', '/srv/end'],
] as const;

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a program of systemd ${distribution.release} gets each word, variable, line of input and credential as it is written`, async (t) => {
    // Arrange
    const NODE = '/usr/local/bin/node';
    const run = (...args: string[]) => [[NODE, '/dump.mjs', ...args]];
    const credentials = Object.fromEntries(
      HARD.filter((text) => text !== '' && text.length < 1_000).map(
        (text, index) => [`c${index}`, text],
      ),
    );
    const services: Record<string, object> = {
      args: { ExecStart: run(...HARD) },
      env: {
        ExecStart: run(),
        Environment: Object.fromEntries(
          HARD.map((text, index) => [`E${index}`, text]),
        ),
      },
      stdin: {
        ExecStart: run(),
        Environment: { READ_STDIN: 'yes' },
        StandardInput: {
          data: [
            { StandardInputText: 'first' },
            { StandardInputData: Buffer.from('raw\0') },
            ...HARD.filter((text) => text !== '').map((StandardInputText) => ({
              StandardInputText,
            })),
          ],
        },
      },
      credentials: {
        ExecStart: run(),
        SetCredential: { ...credentials, [CREDENTIAL]: 'x' },
        ImportCredential: ['seen.*:new%"\'*.'],
        LoadCredential: [{ id: 'file', path: '/srv/a"b\'c%d$e;#:f' }],
      },
      specifiers: {
        ExecStart: [
          [
            NODE,
            '/dump.mjs',
            specified`%n ${'%n $V'} %%`,
            { variable: 'V' },
            { variables: 'V' },
            { variable: 'NOPE' },
            { variables: 'NOPE' },
          ],
        ],
        Environment: { V: 'a  b' },
      },
      files: {
        ExecStart: run(),
        EnvironmentFile: WILDCARDS.map(([path]) => path),
      },
      search: { ExecStart: [[{ search: '$found' }, '/dump.mjs', 'a', 'b']] },
      argv0: {
        ExecStart: [{ command: [NODE, '/dump.mjs'], argv0: 'my $V %n "name' }],
      },
      shell: {
        ExecStart: [
          {
            shell: 'plain',
            script: `${NODE} /dump.mjs "a b" '$V' "$V" 100%`,
          },
        ],
        Environment: { V: 'a  b' },
      },
      // The path keeps its `$`, and so does the name that the program sees.
      dollars: {
        ExecStart: [['/srv/${V}$$/no%de', '/dump.mjs']],
        Environment: { V: 'x' },
      },
    };
    const names = Object.keys(services);
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles([
      { path: '/dump.mjs', data: DUMP, mode: 0o644 },
      { path: '/srv/a"b\'c%d$e;#:f', data: 'loaded', mode: 0o644 },
      { path: '/etc/credstore/seen.one', data: 'imported', mode: 0o600 },
      ...WILDCARDS.flatMap(([path, match], index) => [
        { path, data: `E${index}=own\n`, mode: 0o644 },
        { path: match, data: `E${index}=other\n`, mode: 0o644 },
      ]),
      ...names.map((name) => ({
        path: `/etc/systemd/system/p-${name}.service`,
        data: render({
          Service: {
            Type: 'oneshot',
            StandardOutput: { append: `/srv/out 100% "${name}` },
            ...services[name],
          },
        }),
        mode: 0o644,
      })),
    ]);

    // Act
    const started = await machine.exec({
      Cmd: [
        'sh',
        '-ec',
        `
          mkdir -p '/srv/\${V}$$'
          ln -s ${NODE} '/srv/\${V}$$/no%de'
          ln -s ${NODE} '/usr/local/bin/$found'
          systemctl daemon-reload
          for name in ${names.join(' ')}; do
            systemctl start "p-$name.service"
            cat '/srv/out 100% "'"$name"
          done
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(started.exitCode, 0, started.output);
    const lines = started.stdout
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line));
    const none = { argv0: NODE, args: [], env: [] };
    const got = Object.fromEntries(
      names.map((name, index) => [name, lines[index]]),
    );
    assert.deepEqual(got, {
      args: { ...none, args: HARD },
      env: { ...none, env: HARD },
      stdin: { ...none, stdin: `first\nraw\0${HARD.slice(1).join('\n')}\n` },
      credentials: {
        ...none,
        credentials: {
          ...credentials,
          [CREDENTIAL]: 'x',
          'new%"\'*.one': 'imported',
          file: 'loaded',
        },
      },
      specifiers: {
        ...none,
        args: ['p-specifiers.service %n $V %', 'a  b', 'a', 'b', ''],
      },
      files: { ...none, env: WILDCARDS.map(() => 'own') },
      search: { ...none, argv0: '$found', args: ['a', 'b'] },
      argv0: { ...none, argv0: 'my $V %n "name' },
      shell: { ...none, args: ['a b', '$V', 'a  b', '100%'] },
      dollars: { ...none, argv0: '/srv/${V}$$/no%de' },
    });
  }),
);

/** Paths with what the parsers of systemd split, unquote, unescape or expand. */
const HARD_PATHS = [
  '/a b',
  "/ap'os",
  '/q"uo',
  '/q"uo\'te',
  String.raw`/back\slash`,
  String.raw`/x\x2dy`,
  '/end\\',
  '/per%cent',
  '/dol$lar',
  '/semi;colon',
  '/#hash',
  '/col:on',
  '/comma,x',
  '/tab\tin',
  '/عé😀',
  String.raw`/a:b c\"'%d`,
  String.raw`/a:b c\'%d`,
] as const;
const without = (lost: RegExp) => HARD_PATHS.filter((path) => !lost.test(path));
/** The paths that a service starts with: systemd reads the others back too, and then loses them. */
const BIND = without(/"/);
const TEMPORARY = without(/[:\\]/);
const IMAGES = without(/["']/);
const EXTENSIONS = without(/["':]/);
/** The mount options of an image, and of the root image, which can have a quote. */
const IMAGE_OPTIONS = { root: 'ro,x=50%', usr: 'nosuid' };
const ROOT_OPTIONS = { root: 'ro,x=50%,y="a\'b;#$é"', usr: 'nosuid' };

/** A key with a value, the property that has it on the bus, and what the property has. */
const READ_BACK: {
  key: string;
  value: unknown;
  property: string;
  expected: unknown;
}[] = [
  {
    key: 'ReadWritePaths',
    value: HARD_PATHS,
    property: 'ReadWritePaths',
    expected: HARD_PATHS,
  },
  {
    key: 'ReadOnlyPaths',
    value: [{ path: '/a b', ignoreMissing: true, inRoot: true }, '/c'],
    property: 'ReadOnlyPaths',
    expected: ['-+/a b', '/c'],
  },
  {
    key: 'BindPaths',
    value: [
      ...BIND,
      ...BIND.map((path) => ({
        source: path,
        destination: `${path}/x 'y`,
        ignoreMissing: true,
        recursive: false,
      })),
    ],
    property: 'BindPaths',
    // 16384 is MS_REC of mount(2).
    expected: [
      ...BIND.map((path) => [path, path, false, 16_384]),
      ...BIND.map((path) => [path, `${path}/x 'y`, true, 0]),
    ],
  },
  {
    key: 'TemporaryFileSystem',
    value: [
      ...TEMPORARY,
      ...TEMPORARY.map((path) => ({ path, options: 'mode=0700,size=50%' })),
    ],
    property: 'TemporaryFileSystem',
    expected: [
      ...TEMPORARY.map((path) => [path, '']),
      ...TEMPORARY.map((path) => [path, 'mode=0700,size=50%']),
    ],
  },
  {
    key: 'MountImages',
    value: IMAGES.map((path) => ({
      source: `/i${path}`,
      destination: `/m${path}`,
      options: IMAGE_OPTIONS,
    })),
    property: 'MountImages',
    expected: IMAGES.map((path) => [
      `/i${path}`,
      `/m${path}`,
      false,
      [
        ['root', 'ro,x=50%'],
        ['usr', 'nosuid'],
      ],
    ]),
  },
  {
    key: 'ExtensionImages',
    value: [
      { source: '/a b\nc', options: { root: 'ro' }, ignoreMissing: true },
      ...EXTENSIONS,
    ],
    property: 'ExtensionImages',
    expected: [
      ['/a b\nc', true, [['root', 'ro']]],
      ...EXTENSIONS.map((path) => [path, false, []]),
    ],
  },
  {
    key: 'RootImageOptions',
    value: ROOT_OPTIONS,
    property: 'RootImageOptions',
    expected: Object.entries(ROOT_OPTIONS),
  },
  {
    key: 'StateDirectory',
    value: [
      { path: "a:b '\\%", symlink: 'c d\n', readOnly: true },
      { path: 'e', readOnly: true },
      ' f',
    ],
    property: 'StateDirectorySymlink',
    expected: [
      [' f', '', 0],
      ["a:b '\\%", 'c d\n', 1],
      ['e', '', 1],
    ],
  },
  {
    key: 'ExecSearchPath',
    value: HARD_PATHS,
    property: 'ExecSearchPath',
    expected: HARD_PATHS,
  },
  {
    key: 'OpenFile',
    value: [
      {
        path: '/a:b\nc%d ',
        name: 'n',
        mode: 'append',
        graceful: true,
      },
      { path: '/g', graceful: true },
    ],
    property: 'OpenFile',
    // The bits of `append` and `graceful`.
    expected: [
      ['/a:b\nc%d ', 'n', 10],
      ['/g', 'g', 8],
    ],
  },
  {
    key: 'UnsetEnvironment',
    value: ['A', 'B=c d"e\\%\n$x'],
    property: 'UnsetEnvironment',
    expected: ['A', 'B=c d"e\\%\n$x'],
  },
  {
    key: 'SupplementaryGroups',
    value: ['root', 'a b', String.raw`c\d`],
    property: 'SupplementaryGroups',
    expected: ['root', 'a b', String.raw`c\d`],
  },
  {
    key: 'SyslogIdentifier',
    value: 'a "b\' $x %h \\y',
    property: 'SyslogIdentifier',
    expected: 'a "b\' $x %h \\y',
  },
  {
    key: 'CapabilityBoundingSet',
    value: 'none',
    property: 'CapabilityBoundingSet',
    expected: 0,
  },
  // systemd reads a bare number as microseconds here, and as nanoseconds in the next.
  {
    key: 'LimitRTTIME',
    value: new TimeSpanExpression('1min 5', 65_000_000n),
    property: 'LimitRTTIME',
    expected: 65_000_000,
  },
  {
    key: 'TimerSlackNSec',
    value: 5,
    property: 'TimerSlackNSec',
    expected: 5_000_000_000,
  },
  {
    key: 'LimitCPU',
    value: { soft: 5, hard: '1min' },
    property: 'LimitCPU',
    expected: 60,
  },
];

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} reads each value back as it is written`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      READ_BACK.map(({ key, value }) => ({
        path: `/etc/systemd/system/r-${key}.service`,
        data: render({
          Service: { ExecStart: [['/bin/true']], [key]: value },
        }),
        mode: 0o644,
      })),
    );

    // Act
    const read = await machine.exec({
      Cmd: [
        'bash',
        '-ec',
        `
          systemctl daemon-reload
          bus='busctl --json=short call org.freedesktop.systemd1'
          ${READ_BACK.map(
            ({ key, property }) => `
          path=$($bus /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager LoadUnit s r-${key}.service | cut -d'"' -f8)
          $bus "$path" org.freedesktop.DBus.Properties Get ss org.freedesktop.systemd1.Service ${property}`,
          ).join('')}
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(read.exitCode, 0, read.output);
    const Property = z.object({
      data: z.tuple([z.object({ data: z.unknown() })]),
    });
    assert.deepEqual(
      read.stdout
        .trim()
        .split('\n')
        .map((line) => Property.parse(JSON.parse(line)).data[0].data),
      READ_BACK.map(({ expected }) => expected),
    );
  }),
);

const JournalEntry = z.object({
  A: z.union([z.string(), z.array(z.number())]),
  B: z.string(),
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a service of systemd ${distribution.release} starts with each path and field of the journal as it is written`, async (t) => {
    // Arrange
    const fields = { A: ' a"\'\\%\uFFFEb', B: 'tab\tin %n ' };
    const folders = BIND.map((path) => path.slice(1));
    const mounts: Record<string, object> = {
      BindPaths: BIND.map((path) => ({
        source: path,
        destination: `${path}/m`,
        ignoreMissing: true,
      })),
      TemporaryFileSystem: TEMPORARY,
      MountImages: IMAGES.map((path) => ({
        source: path,
        destination: path,
        ignoreMissing: true,
        options: IMAGE_OPTIONS,
      })),
      ExtensionImages: EXTENSIONS.map((path) => ({
        source: path,
        ignoreMissing: true,
        options: IMAGE_OPTIONS,
      })),
    };
    const services: Record<string, object> = {
      ...Object.fromEntries(
        Object.entries(mounts).map(([key, value]) => [key, { [key]: value }]),
      ),
      folders: {
        StateDirectory: folders.map((name, index) => ({
          path: `paths/${name}`,
          symlink: `links/${index}${name}`,
        })),
      },
      options: { RootImageOptions: ROOT_OPTIONS },
      fields: {
        // systemd 263 deletes the file of the fields when the service ends, and journald can read it after that. So the service ends after journald has the line.
        ExecStart: [
          ['/bin/echo', 'mark'],
          ['/usr/bin/journalctl', '--sync'],
        ],
        LogExtraFields: fields,
      },
    };
    const names = Object.keys(services);
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      names.map((name) => ({
        path: `/etc/systemd/system/s-${name}.service`,
        data: render({
          Service: {
            Type: 'oneshot',
            ExecStart: [['/bin/true']],
            ...services[name],
          },
        }),
        mode: 0o644,
      })),
    );

    // Act
    const started = await machine.exec({
      Cmd: [
        'bash',
        '-ec',
        `
          systemctl daemon-reload
          for name in ${names.join(' ')}; do
            systemctl start "s-$name.service" || true
            systemctl show --value --property ExecMainStatus "s-$name.service"
          done 2>/dev/null
          for folder in paths links; do
            node -p 'JSON.stringify(fs.readdirSync("/var/lib/'$folder'"))'
          done
          journalctl --output json --unit s-fields.service MESSAGE=mark
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(started.exitCode, 0, started.output);
    const lines = started.stdout.trim().split('\n');
    // The container has no mount namespaces, so a service with a mount ends with 226 once systemd has read its paths. It ends with 1 when systemd cannot read them.
    assert.deepEqual(
      Object.fromEntries(names.map((name, index) => [name, lines[index]])),
      Object.fromEntries(
        names.map((name) => [name, name in mounts ? '226' : '0']),
      ),
    );
    const [paths, links, entry] = lines
      .slice(names.length)
      .map((line): unknown => JSON.parse(line));
    assert.deepEqual(
      new Set(z.array(z.string()).parse(paths)),
      new Set(folders),
    );
    assert.deepEqual(
      new Set(z.array(z.string()).parse(links)),
      new Set(folders.map((name, index) => `${index}${name}`)),
    );
    const { A, B } = JournalEntry.parse(entry);
    assert.deepEqual(
      // The journal prints the bytes of a text with a noncharacter.
      { A: typeof A === 'string' ? A : Buffer.from(A).toString(), B },
      fields,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} takes the sockets in the order of their lines, and enables what a template names with its default instance`, async (t) => {
    // Arrange
    const service = { ExecStart: [['/bin/true']] };
    const units = {
      'lines.service': render({ Service: service }),
      'lines.socket': render({
        Socket: {
          Listen: [
            { ListenStream: '/run/s1' },
            { ListenFIFO: '/run/f' },
            { ListenDatagram: '/run/d' },
            { ListenStream: '/run/s2' },
          ],
        },
      }),
      'one@.service': render({
        Service: service,
        Install: {
          Also: [specified`other@%i.service`],
          DefaultInstance: 'main',
          WantedBy: ['multi-user.target'],
        },
      }),
      'other@.service': render({
        Service: service,
        Install: { WantedBy: ['multi-user.target'] },
      }),
    };
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      Object.entries(units).map(([name, data]) => ({
        path: `/etc/systemd/system/${name}`,
        data,
        mode: 0o644,
      })),
    );

    // Act
    const read = await machine.exec({
      Cmd: [
        'sh',
        '-ec',
        `
          systemctl daemon-reload
          systemctl show --value --property Listen lines.socket
          systemctl enable one@.service 2>/dev/null
          systemctl is-enabled one@main.service other@main.service
        `,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(read.exitCode, 0, read.output);
    assert.deepEqual(read.stdout.trim().split('\n'), [
      '/run/s1 (Stream)',
      '/run/f (FIFO)',
      '/run/d (Datagram)',
      '/run/s2 (Stream)',
      'enabled',
      'enabled',
    ]);
  }),
);

void test('systemd 259 reads a leading 0 of a percentage as octal, without a word', async (t) => {
  // Arrange
  const services = OCTAL_LIMITS.flatMap((key, index) =>
    ['010%', '8%'].map((value) => ({
      name: `${value === '8%' ? 'decimal' : 'octal'}-${index}.service`,
      key,
      text: `[Service]\nExecStart=/bin/true\n${key}=${value}\n`,
    })),
  );
  await using machine = await startMachine(UBUNTU, t.signal);
  await loadUnitFiles(machine, SYSTEM_MANAGER, services);

  // Act
  const answers = await verdicts(machine, services);
  const shown = await machine.exec({
    Cmd: [
      'sh',
      '-ec',
      'while [ $# -gt 0 ]; do systemctl show --value -p "$2" -- "$1"; shift 2; done',
      'sh',
      ...services.flatMap(({ name, key }) => [name, key]),
    ],
    ...ROOT,
  });
  const checks = await machine.exec({
    Cmd: [
      'sh',
      '-c',
      'for check in "$@"; do systemd-analyze condition "$check" >/dev/null 2>&1; echo $?; done',
      'sh',
      // systemd refuses a limit above 100%: 144 without the 0, and the octal of 101.
      'ConditionMemoryPressure=144%',
      'ConditionMemoryPressure=0145%',
      ...OCTAL_PRESSURES.map(([key, , whole]) => `${key}=${whole}`),
    ],
    ...ROOT,
  });

  // Assert
  assert.deepEqual(
    answers.map(({ says }) => says),
    services.map(() => []),
  );
  const values = shown.stdout.trim().split('\n');
  assert.deepEqual(
    OCTAL_LIMITS.filter(
      (_, index) => values[index * 2] !== values[index * 2 + 1],
    ),
    [],
  );
  assert.deepEqual(checks.stdout.trim().split('\n'), [
    '1',
    '1',
    ...OCTAL_PRESSURES.map(() => '0'),
  ]);
});

/** For each kind that takes one, a value with `%I`. The name of a user or a unit with a newline is no name, and systemd then does not load the unit. */
const UNESCAPING: {
  readonly [K in Kind]?: KindValues[K] | readonly KindValues[K][];
} = {
  bind_paths: [
    { source: specified`/run/%I`, destination: '/m', ignoreMissing: true },
  ],
  bus_name: specified`%I`,
  colon_separated_paths: [specified`/run/%I`],
  directories_configuration: [{ path: specified`q/%I` }],
  directories_linked: [{ path: specified`q/%I`, symlink: specified`l/%I` }],
  environ: { A: specified`%I` },
  exec_input: { file: specified`/run/%I` },
  exec_output: { append: specified`/run/%I` },
  extension_images: [{ source: specified`/run/%I`, ignoreMissing: true }],
  ip_filter_bpf_progs: [specified`/run/%I`],
  load_credential: [{ id: 'a', path: specified`/run/%I` }],
  log_extra_fields: { A: specified`%I` },
  mount_images: [
    { source: specified`/run/%I`, destination: '/m', ignoreMissing: true },
  ],
  namespace_path_strv: [{ path: specified`/run/%I`, ignoreMissing: true }],
  pid_file: specified`/run/%I`,
  service_sockets: [specified`%I.socket`],
  temporary_filesystems: [specified`/run/%I`],
  unit_env_file: [{ path: specified`/run/%I`, ignoreMissing: true }],
  unit_path_printf: specified`/run/%I`,
  unit_slice: specified`%I.slice`,
  unit_string_printf: specified`%I`,
  working_directory: { path: specified`/run/%I`, ignoreMissing: true },
};

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`the name of an instance changes no other setting of a service of systemd ${distribution.release}, whatever key has it`, async (t) => {
    // Arrange
    const service = { Type: 'oneshot', ExecStart: [['/bin/true']] };
    const units = {
      // Written by hand, to see that the probe finds what the renderer refuses.
      control: `${render({ Service: service })}SyslogIdentifier=%I\n`,
      ...Object.fromEntries(
        Object.entries(SECTIONS.Service).flatMap(([key, kind]) => {
          const value = UNESCAPING[kind];
          return value === undefined || UNESCAPED.has(key)
            ? []
            : [[key, render({ Service: { ...service, [key]: value } })]];
        }),
      ),
    };
    await using machine = await startMachine(distribution, t.signal);
    await machine.writeFiles(
      Object.entries(units).map(([key, data]) => ({
        path: `/etc/systemd/system/i-${key}@.service`,
        data,
        mode: 0o644,
      })),
    );
    const names = Object.keys(units).map((key) =>
      instanceName(`i-${key}@.service`, 'x\nexec-context-umask=no-mode'),
    );

    // Act
    const started = await machine.exec({
      Cmd: [
        'bash',
        '-ec',
        `
          systemctl daemon-reload
          for name in "$@"; do
            systemctl start "$name" 2>/dev/null || true
            systemctl show --property LoadState,ExecMainStatus "$name" | sort | paste -sd ' '
          done
        `,
        'bash',
        ...names,
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(started.exitCode, 0, started.output);
    const answers = started.stdout.trim().split('\n');
    // The process that starts the service ends with 1 at a mode that it cannot read, and with 0, or 226 for a mount, at the name as a text.
    assert.deepEqual(
      Object.keys(units).filter(
        (_, index) =>
          !/^ExecMainStatus=(?:0|226) LoadState=loaded$/.test(
            answers[index] ?? '',
          ),
      ),
      ['control'],
    );
    assert.equal(answers[0], 'ExecMainStatus=1 LoadState=loaded');
  }),
);
