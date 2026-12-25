// The one place where a person decides: for each function that systemd reads a value with,
// the TypeScript type of the value and how it is written. scripts/directives.ts writes the
// decision into src/directives.generated.ts, and stops at a function with no row here.

/** How one value is written. A generated file shows each name with its text. */
export const ENCODERS = {
  boolean: '`true` or `false`',
  word: 'a word, with `yes` for `true` and `no` for `false`',
  plain: 'the number or the word itself',
  octal: 'four octal digits: `0o644` gives `0644`',
  span: 'the time span, where each number has its unit: `5` gives `5s`, because some keys read a bare number as microseconds or nanoseconds',
  'nanosecond-span': 'the same, for a key that counts nanoseconds',
  limit: '`soft:hard`, or one value',
  'limit-span': '`soft:hard`, or one value, each written as a time span',
  literal:
    'the text as it is: systemd expands no specifier here, so its `%` stays',
  text: 'the text with `%` doubled, because systemd expands specifiers here',
  'escaped-text': 'the text C-escaped, with `%` doubled',
  base64: 'the bytes in Base64',
  'working-directory': 'the path, with `-` before one that may be missing',
  'environment-file':
    'the path, with `-` before one that may be missing, and a `\\` before `*`, `?`, `[` and `\\`: systemd reads a wildcard here',
  'namespace-path': 'the path, with `-` and `+` before it',
  command:
    'the prefixes, then the words: `%` doubled, and `$` doubled in each word but the program',
  variables: '`NAME=value` as words, with `%` doubled',
  'log-fields':
    '`NAME=value` as words, with `%` doubled, and no newline in a value',
  'exec-directory': '`path:symlink:ro`',
  'bind-path': '`-source:destination:rbind`',
  'temporary-file-system': '`path:options`',
  image: '`-source:destination:options`',
  'extension-image': '`-source:options`',
  'partition-options':
    '`partition:options` for each partition, as words in one line, with `%` doubled',
  credential: '`id:path`',
  'credential-glob': '`glob:name`, and the `%` of the name stays',
  'credential-values':
    '`id:value`, one line for each, C-escaped, and the `%` of a value stays',
  'encrypted-credential-values':
    '`id:` and the bytes in Base64, one line for each',
  'open-file': '`path:name:options`, and its `%` stays',
  input:
    'the word, or `file:` and the path. The lines of a `data` come after its word',
  output: 'the word, or `append:` and its kind and the path',
  'allow-or-deny': 'words, with `~` before a deny list',
  'capability-set':
    'words, with `~` before a deny list. `none` is the empty value, which takes every capability away',
  'system-call-filter': 'words, with `~` before a deny list, and `name:error`',
  patterns:
    'one line for each, with `~` before a denied one, and its `%` stays',
  'comma-list': 'the names joined with `,`, or `any`',
  controllers:
    '`yes`, `no`, or the names as words. No name is the empty value: `yes` with no controller',
  ranges: 'the ranges as words, or the word',
  'device-access': '`node rwm`',
  'device-value': '`node value`',
  'device-span': '`node value`, where the value is a time span',
  'socket-bind': '`family:protocol:ports`',
  'nft-set': '`source:family:table:set`',
  'bpf-program': '`type:path`',
  attributes: '`name=value`, one line for each',
  hostname: 'the word, or `mode:hostname`',
  condition: '`|` and `!` before the value, with `%` doubled',
  calendar: 'the text of the expression',
} as const;
export type Encoder = keyof typeof ENCODERS;

/** What is between the values of a key that takes a list. */
export const JOINS = {
  lines: 'one line `Key=value` for each value',
  words:
    'one line of words, with quotes where one needs them, and a `\\` before a quote and a `\\`',
  'c-words': 'one line of words in quotes, C-escaped',
  'escaped-words':
    'one line of words, with a `\\` before a space and a `\\`: systemd reads a quote here as a part of the word',
  'verbatim-words':
    'one line of words, with quotes where one needs them. A `\\` stays one',
  'bare-words':
    'one line of words, as they are: systemd reads no quote and no `\\` here',
  tuples: 'one line of words, which the encoder has quoted',
  colons:
    'one line, with `:` between the values, and a `\\` before one inside a value',
} as const;
export type Join = keyof typeof JOINS;

export interface One {
  /** A TypeScript type, of the values in src/values.ts and the words of systemd. */
  readonly type: string;
  readonly encoder: Encoder;
}
/** A key that takes a list. `type` is the type of one member. */
export interface Many extends One {
  readonly join: Join;
}
export type Kind = One | Many;

const one = (
  type: string,
  encoder: Encoder,
  names: readonly string[],
): [string, Kind][] => names.map((name) => [name, { type, encoder }]);
const many = (
  type: string,
  encoder: Encoder,
  join: Join,
  names: readonly string[],
): [string, Kind][] => names.map((name) => [name, { type, encoder, join }]);

/**
 * Each kind of value by its name: the function of systemd that reads it, without
 * `config_parse_`. The names of BY_KEY, at the end, are not functions.
 */
export const KINDS: ReadonlyMap<string, Kind> = new Map([
  ...one('boolean', 'boolean', [
    'bool',
    'tristate',
    'private_pids',
    'private_bpf',
  ]),
  ...one('TimeSpan', 'span', [
    'sec',
    'sec_fix_0',
    'sec_def_infinity',
    'service_timeout',
    'service_timeout_abort',
    'job_timeout_sec',
    'job_running_timeout_sec',
  ]),
  ...one('FiniteTimeSpan', 'span', ['managed_oom_mem_pressure_duration_sec']),
  ...one('NanosecondSpan', 'nanosecond-span', ['nsec']),
  ...one('number', 'plain', [
    'unsigned',
    'int',
    'long',
    'exec_nice',
    'exec_oom_score_adjust',
    'exec_io_priority',
    'exec_cpu_sched_prio',
    'swap_priority',
    'exit_status',
    'tty_size',
    'cg_weight',
  ]),
  ...one("number | 'infinity'", 'plain', ['concurrency_max']),
  ...one("number | 'idle'", 'plain', ['cg_cpu_weight']),
  ...one('number', 'octal', ['mode']),
  ...one('Size', 'plain', ['iec_size', 'iec_size_long']),
  ...one("Size | Percent | 'infinity'", 'plain', ['memory_limit']),
  ...one("number | Percent | 'infinity'", 'plain', ['tasks_max']),
  ...one('Percent', 'plain', ['cpu_quota', 'managed_oom_mem_pressure_limit']),
  ...one('Size | Percent', 'plain', ['exec_quota']),
  ...one('ProcessSignal', 'plain', ['signal']),
  ...one('Text', 'text', [
    'unit_string_printf',
    'mount_node',
    'unit_description',
    'reboot_parameter',
    'fdname',
    'bus_name',
    'user_group_compat',
  ]),
  ...one('string', 'literal', [
    'string',
    'delegate_subgroup',
    'exec_root_hash',
    'image_policy',
  ]),
  ...one('Personality', 'plain', ['personality']),
  ...one('string', 'text', [
    'socket_bindtodevice',
    'bind_network_interface',
    'log_namespace',
    'exec_apparmor_profile',
    'exec_smack_process_label',
    'exec_selinux_context',
  ]),
  ...one('Text', 'escaped-text', ['exec_input_text']),
  ...one('Path', 'text', ['unit_path_printf', 'pid_file']),
  ...one('AbsolutePath', 'literal', ['exec_root_hash_sig']),
  ...many('Path', 'text', 'lines', ['path_spec', 'ip_filter_bpf_progs']),
  ...one(
    "Path | '~' | { readonly path: Path; readonly ignoreMissing: true }",
    'working-directory',
    ['working_directory'],
  ),
  ...many('Path', 'text', 'colons', ['colon_separated_paths']),
  ...many('Path | NamespacePath', 'namespace-path', 'words', [
    'namespace_path_strv',
  ]),
  ...many('Path', 'text', 'words', [
    'unit_mounts_for',
    'unit_path_strv_printf',
  ]),
  ...many('UnitName | Specified', 'text', 'bare-words', ['unit_deps']),
  ...many("UnitName<'socket'> | Specified", 'text', 'escaped-words', [
    'service_sockets',
  ]),
  ...one('UnitName | Specified', 'text', ['trigger_unit']),
  ...one("UnitName<'service'> | Specified", 'text', ['socket_service']),
  ...one("UnitName<'slice'> | Specified", 'text', ['unit_slice']),
  ...many('Command', 'command', 'lines', ['exec']),
  ...one('Readonly<Record<string, Text>>', 'variables', ['environ']),
  ...one('Readonly<Record<string, Text>>', 'log-fields', ['log_extra_fields']),
  ...many('Path | OptionalPath', 'environment-file', 'lines', [
    'unit_env_file',
  ]),
  ...many('string', 'text', 'words', ['pass_environ']),
  ...many('string', 'text', 'c-words', ['unset_environ']),
  ...one('Readonly<Partial<Record<Partition, string>>>', 'partition-options', [
    'root_image_options',
  ]),
  ...many('string', 'text', 'escaped-words', ['tags']),
  ...many('Path | BindPath', 'bind-path', 'tuples', ['bind_paths']),
  ...many('Path | TemporaryFileSystem', 'temporary-file-system', 'words', [
    'temporary_filesystems',
  ]),
  ...many('Path | Image', 'image', 'tuples', ['mount_images']),
  ...many('Path | Image', 'extension-image', 'tuples', ['extension_images']),
  ...many('Credential', 'credential', 'lines', ['load_credential']),
  ...many('string', 'credential-glob', 'lines', ['import_credential']),
  ...many('OpenFile', 'open-file', 'lines', ['open_file']),
  ...one('ServiceInput', 'input', ['exec_input']),
  ...one('ServiceOutput', 'output', ['exec_output']),
  ...one('Uint8Array', 'base64', ['exec_input_data']),
  ...one('EmergencyAction<M>', 'plain', ['emergency_action']),
  ...many('ProcessSignal | ExitStatusName', 'plain', 'bare-words', [
    'set_status',
  ]),
  ...many('DocumentationUri', 'text', 'verbatim-words', ['documentation']),
  ...one("AllowOrDeny<Capability> | 'none'", 'capability-set', [
    'capability_set',
  ]),
  ...one('SystemCallFilter', 'system-call-filter', ['syscall_filter']),
  ...one('AllowOrDeny<SystemCall>', 'allow-or-deny', ['syscall_log']),
  ...many('SystemCallArchitecture', 'plain', 'bare-words', ['syscall_archs']),
  ...one("ErrorName | 'kill'", 'plain', ['syscall_errno']),
  ...one("AllowOrDeny<AddressFamily> | 'none'", 'allow-or-deny', [
    'address_families',
  ]),
  ...one('AllowOrDeny<FileSystem>', 'allow-or-deny', ['restrict_filesystems']),
  ...one('AllowOrDeny<string>', 'allow-or-deny', [
    'restrict_network_interfaces',
    'io_uring_filter',
  ]),
  ...one('AllowOrDeny<string>', 'patterns', ['log_filter_patterns']),
  ...one(
    "boolean | AllowOrDeny<'extensions' | 'credentials'>",
    'allow-or-deny',
    ['service_refresh_on_reload'],
  ),
  ...one("readonly string[] | 'any'", 'comma-list', [
    'bpf_delegate_commands',
    'bpf_delegate_maps',
    'bpf_delegate_programs',
    'bpf_delegate_attachments',
  ]),
  ...many('SecureBit', 'plain', 'bare-words', ['exec_secure_bits']),
  ...many('CoredumpMapping', 'plain', 'bare-words', ['exec_coredump_filter']),
  ...one('boolean | readonly CGroupController[]', 'controllers', ['delegate']),
  ...many('CGroupController', 'plain', 'bare-words', ['disable_controllers']),
  ...many('NumberRange', 'plain', 'bare-words', ['unit_cpu_set']),
  ...one("readonly [NumberRange, ...NumberRange[]] | 'all'", 'ranges', [
    'numa_mask',
  ]),
  ...one("readonly NumberRange[] | 'numa'", 'ranges', ['exec_cpu_affinity']),
  ...many('Text', 'text', 'escaped-words', ['user_group_strv_compat']),
  ...many('DeviceAccess', 'device-access', 'lines', ['device_allow']),
  ...many('DeviceValue<number>', 'device-value', 'lines', ['io_device_weight']),
  ...many('DeviceValue<TimeSpan>', 'device-span', 'lines', [
    'io_device_latency',
  ]),
  ...many('DeviceValue<Size>', 'device-value', 'lines', ['io_limit']),
  ...many('AddressPrefix', 'plain', 'bare-words', ['in_addr_prefixes']),
  ...many('SocketBind', 'socket-bind', 'lines', ['cgroup_socket_bind']),
  ...many('NftSet', 'nft-set', 'bare-words', ['cgroup_nft_set']),
  ...many('BpfProgram', 'bpf-program', 'lines', ['bpf_foreign_program']),
  ...one('LogLevel', 'plain', ['log_level']),
  ...one('LogFacility', 'plain', ['log_facility']),
  ...many('string', 'literal', 'verbatim-words', ['managed_oom_rules']),
  ...many('string', 'literal', 'escaped-words', ['luo_sessions']),
  ...one('Readonly<Record<string, string>>', 'attributes', ['xattr']),
  ...one(
    "number | 'low-delay' | 'throughput' | 'reliability' | 'low-cost'",
    'plain',
    ['ip_tos'],
  ),
  ...one("'udplite' | 'sctp' | 'mptcp' | 'mptcp-auto'", 'plain', [
    'socket_protocol',
  ]),
  ...one("'auto' | 'kill'", 'plain', ['managed_oom_mode']),
  ...one("'continue' | 'stop' | 'kill'", 'plain', ['oom_policy']),
  ...one("boolean | 'auto' | 'skip'", 'word', ['pressure_watch']),
  ...one(
    "boolean | 'private' | { readonly mode: 'yes' | 'private'; readonly hostname: string }",
    'hostname',
    ['protect_hostname'],
  ),
  ...many('Condition<Path>', 'condition', 'lines', ['unit_condition_path']),

  // The enumerations. Their words come from the interface description of systemd, where
  // each has the name that it has here.
  ...one('ServiceType', 'word', ['service_type']),
  ...one('ServiceExitType', 'word', ['service_exit_type']),
  // Its `no` is a word and no boolean: systemd refuses `Restart=false`.
  ...one('ServiceRestart', 'plain', ['service_restart']),
  ...one('ServiceRestartMode', 'word', ['service_restart_mode']),
  ...one('ServiceTimeoutFailureMode', 'word', ['service_timeout_failure_mode']),
  ...one('NotifyAccess', 'word', ['notify_access']),
  ...one('ExecPreserveMode', 'word', ['exec_preserve_mode']),
  ...one('CollectMode', 'word', ['collect_mode']),
  ...one('JobMode', 'word', ['job_mode']),
  ...one('KillMode', 'word', ['kill_mode']),
  ...one('IOSchedulingClass', 'word', ['exec_io_class']),
  ...one('CPUSchedulingPolicy', 'word', ['exec_cpu_sched_policy']),
  ...one('NUMAPolicy', 'word', ['numa_policy']),
  ...one('ExecKeyringMode', 'word', ['exec_keyring_mode']),
  ...one('ProtectProc', 'word', ['protect_proc']),
  ...one('ProcSubset', 'word', ['proc_subset']),
  ...one('PrivateTmp', 'word', ['private_tmp']),
  ...one('PrivateUsers', 'word', ['private_users']),
  ...one('ProtectControlGroups', 'word', ['protect_control_groups']),
  ...one('ProtectSystem', 'word', ['protect_system']),
  ...one('ProtectHome', 'word', ['protect_home']),
  ...one('MountPropagationFlag', 'word', ['exec_mount_propagation_flag']),
  ...one('ExecUtmpMode', 'word', ['exec_utmp_mode']),
  ...one('MemoryTHP', 'word', ['exec_memory_thp']),
  ...one('CGroupDevicePolicy', 'word', ['device_policy']),
  ...one('ManagedOOMPreference', 'word', ['managed_oom_preference']),
  ...one('CPUSetPartition', 'word', ['cpuset_partition']),
  ...one('SocketBindIPv6Only', 'word', ['socket_bind']),
  ...one('SocketTimestamping', 'word', ['socket_timestamping']),
  ...one('SocketDeferTrigger', 'word', ['socket_defer_trigger']),

  // Of BY_KEY.
  ...many('CalendarExpression', 'calendar', 'lines', ['timer_calendar']),
  ...many('TimeSpan', 'span', 'lines', ['timer_span']),
  ...one('Path | SocketAddress', 'text', ['listen_socket']),
  // Only AF_UNIX has a socket of this type.
  ...one('Path | `@${string}`', 'text', ['listen_packet']),
  ...one('Path', 'text', ['listen_path']),
  ...one('string', 'text', ['listen_netlink']),
  ...one('AbsolutePath', 'text', ['listen_message_queue']),
  ...many('UnitName | Specified', 'text', 'bare-words', ['install_units']),
  ...many('UnitName | Specified', 'text', 'escaped-words', ['install_also']),
  ...one('string', 'text', ['install_instance']),
  // The functions of rlimit-util.c, one for each kind of limit.
  ...one("ResourceLimit<number | 'infinity'>", 'limit', ['limit_count']),
  ...one("ResourceLimit<Size | 'infinity'>", 'limit', ['limit_size']),
  ...one('ResourceLimit<TimeSpan>', 'limit-span', ['limit_span']),
  ...one('NiceLimit', 'limit', ['limit_nice']),
  ...many('string | ExecDirectory', 'exec-directory', 'tuples', [
    'directories_linked',
  ]),
  ...many('string | ConfigurationFolder', 'exec-directory', 'tuples', [
    'directories_configuration',
  ]),
  ...one('Readonly<Record<string, string>>', 'credential-values', [
    'credential_text',
  ]),
  ...one(
    'Readonly<Record<string, Uint8Array>>',
    'encrypted-credential-values',
    ['credential_encrypted'],
  ),
  ...one('boolean | AllowOrDeny<NamespaceType>', 'allow-or-deny', [
    'namespaces_restricted',
  ]),
  // The user namespace cannot be delegated.
  ...one(
    "boolean | AllowOrDeny<Exclude<NamespaceType, 'user'>>",
    'allow-or-deny',
    ['namespaces_delegated'],
  ),
  ...many('Condition<Text>', 'condition', 'lines', ['condition_text']),
  ...many('Condition<string>', 'condition', 'lines', [
    'condition_string',
    'condition_pressure',
  ]),
  ...many('Condition<boolean>', 'condition', 'lines', ['condition_boolean']),
  ...many('Condition<boolean | string>', 'condition', 'lines', [
    'condition_virtualization',
  ]),
  ...many('Condition<Architecture>', 'condition', 'lines', [
    'condition_architecture',
  ]),
  ...many('Condition<Capability>', 'condition', 'lines', [
    'condition_capability',
  ]),
  ...many('Condition<Compared<Size>>', 'condition', 'lines', [
    'condition_size',
  ]),
  ...many('Condition<Compared<number>>', 'condition', 'lines', [
    'condition_count',
  ]),
  ...many('Condition<Compared<string>>', 'condition', 'lines', [
    'condition_version',
  ]),
]);

const conditions = (kind: string, names: readonly string[]) =>
  names.flatMap((name): [string, string][] => [
    [`Condition${name}`, kind],
    [`Assert${name}`, kind],
  ]);

/**
 * The functions that read keys with different values, and `NULL`, the entry of a key that
 * systemctl reads and the manager does not. The kind of such a key depends on its name.
 */
export const BY_KEY: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(
  [
    [
      'timer',
      new Map([
        ['OnCalendar', 'timer_calendar'],
        ['OnActiveSec', 'timer_span'],
        ['OnBootSec', 'timer_span'],
        ['OnStartupSec', 'timer_span'],
        ['OnUnitActiveSec', 'timer_span'],
        ['OnUnitInactiveSec', 'timer_span'],
      ]),
    ],
    [
      'socket_listen',
      new Map([
        ['ListenStream', 'listen_socket'],
        ['ListenDatagram', 'listen_socket'],
        ['ListenSequentialPacket', 'listen_packet'],
        ['ListenFIFO', 'listen_path'],
        ['ListenSpecial', 'listen_path'],
        ['ListenUSBFunction', 'listen_path'],
        ['ListenNetlink', 'listen_netlink'],
        ['ListenMessageQueue', 'listen_message_queue'],
      ]),
    ],
    [
      'rlimit',
      new Map([
        ['LimitCPU', 'limit_span'],
        ['LimitFSIZE', 'limit_size'],
        ['LimitDATA', 'limit_size'],
        ['LimitSTACK', 'limit_size'],
        ['LimitCORE', 'limit_size'],
        ['LimitRSS', 'limit_size'],
        ['LimitNOFILE', 'limit_count'],
        ['LimitAS', 'limit_size'],
        ['LimitNPROC', 'limit_count'],
        ['LimitMEMLOCK', 'limit_size'],
        ['LimitLOCKS', 'limit_count'],
        ['LimitSIGPENDING', 'limit_count'],
        ['LimitMSGQUEUE', 'limit_size'],
        ['LimitNICE', 'limit_nice'],
        ['LimitRTPRIO', 'limit_count'],
        ['LimitRTTIME', 'limit_span'],
      ]),
    ],
    [
      'exec_directories',
      new Map([
        ['RuntimeDirectory', 'directories_linked'],
        ['StateDirectory', 'directories_linked'],
        ['CacheDirectory', 'directories_linked'],
        ['LogsDirectory', 'directories_linked'],
        ['ConfigurationDirectory', 'directories_configuration'],
      ]),
    ],
    [
      'set_credential',
      new Map([
        ['SetCredential', 'credential_text'],
        ['SetCredentialEncrypted', 'credential_encrypted'],
      ]),
    ],
    [
      'namespace_flags',
      new Map([
        ['RestrictNamespaces', 'namespaces_restricted'],
        ['DelegateNamespaces', 'namespaces_delegated'],
      ]),
    ],
    [
      'NULL',
      new Map([
        ['Alias', 'install_units'],
        ['WantedBy', 'install_units'],
        ['RequiredBy', 'install_units'],
        ['UpheldBy', 'install_units'],
        ['Also', 'install_also'],
        ['DefaultInstance', 'install_instance'],
      ]),
    ],
    [
      'unit_condition_string',
      new Map([
        ...conditions('condition_text', [
          'Firmware',
          'Host',
          'KernelCommandLine',
          'Credential',
          'Environment',
          'User',
          'Group',
          'ControlGroupController',
          'OSRelease',
          'MachineTag',
          'KernelModuleLoaded',
        ]),
        ...conditions('condition_string', [
          'CPUFeature',
          'Security',
          'Version',
          'Fraction',
        ]),
        ...conditions('condition_pressure', [
          'MemoryPressure',
          'CPUPressure',
          'IOPressure',
        ]),
        ...conditions('condition_boolean', ['ACPower', 'FirstBoot']),
        ...conditions('condition_virtualization', ['Virtualization']),
        ...conditions('condition_architecture', ['Architecture']),
        ...conditions('condition_capability', ['Capability']),
        ...conditions('condition_size', ['Memory']),
        ...conditions('condition_count', ['CPUs']),
        ...conditions('condition_version', ['KernelVersion']),
      ]),
    ],
  ],
);

/**
 * The functions that add to one list of systemd, whichever key the line has, so the order of
 * the lines is the meaning: systemd.socket(5), "passed in the order of configuration", and
 * systemd.exec(5), "joined strictly in the order the settings appear in the unit file". Each
 * has the key that holds the list.
 */
export const IN_ORDER: ReadonlyMap<string, string> = new Map([
  ['socket_listen', 'Listen'],
  ['exec_input_text', 'StandardInput'],
  ['exec_input_data', 'StandardInput'],
]);

/** What a type of words cannot say: the names that depend on the machine. */
export const COMMENTS: ReadonlyMap<string, string> = new Map([
  [
    'SystemCall',
    'The names of all processors together. A machine ignores a name that its processor or its libseccomp does not have, as an x86-64 with systemd 263 does with 57 of them. `systemd-analyze verify <file>` lists those of a unit file: "System call … is not known, ignoring".',
  ],
  [
    'Personality',
    'A systemd takes the words of the processor that it was built for, as `x86-64` and `x86` on an x86-64, and ignores the others.',
  ],
  [
    'SecureBit',
    'A systemd ignores a word that it does not have, and says nothing.',
  ],
  [
    'SystemCallArchitecture',
    'A systemd ignores a name that the libseccomp it was built with does not have: that can be `loongarch64` and `riscv64`, and before systemd 263 also `parisc` and `parisc64`.',
  ],
]);

/** What the type of a value cannot say about the keys of its kind. */
export const KEY_NOTES: ReadonlyMap<string, string> = new Map([
  ['io_limit', 'A unit is 1000 here, not 1024: `1M` is 1000000.'],
  ['socket_protocol', '`mptcp-auto` is since 263.'],
  [
    'exec_secure_bits',
    'systemd 259 ignores `no-cap-ambient-raise`, `exec-restrict-file`, `exec-deny-interactive` and the `-locked` word of each, and says nothing.',
  ],
  ['managed_oom_mem_pressure_duration_sec', 'Nothing below 1 second.'],
]);

/**
 * The type of a key that ignores some values of its kind. systemd loads a unit with
 * `Before=x.device` and prints "Dependency Before=x.device ignored (.device units cannot be
 * delayed)", and does so for no other dependency key.
 */
export const KEY_TYPES: ReadonlyMap<string, string> = new Map([
  ['Before', "UnitName<Exclude<UnitType, 'device'>> | Specified"],
]);

/** The controllers of cgroup v1, which the interface description still has. Delegate= takes none of them: systemd.resource-control(5). */
export const LEGACY_CONTROLLERS = ['cpuacct', 'blkio', 'devices'];

/**
 * The keys that only the system manager can apply, where the page has no mark for it. In a user
 * manager a service ends with 216/GROUP for each of the first three, and systemd refuses a unit
 * with `DynamicUser`: "enabled for user unit, which is not supported".
 */
export const SYSTEM_ONLY = [
  'User',
  'Group',
  'SupplementaryGroups',
  'DynamicUser',
];

/**
 * The keys of each item that systemd writes for the process that starts the service on a line
 * with no escape, so a newline or a carriage return in the text begins another key there.
 * scripts/drift.ts reads the items from the source of the two systemds of the tests, and the
 * directives script stops at one that is neither here nor in HARMLESS_ITEMS, and at one that
 * neither systemd writes so. A `*` is a part of the name that systemd takes from a table.
 */
export const RAW_ITEMS: ReadonlyMap<string, readonly string[]> = new Map([
  ['exec-context-ipc-namespace-path', ['IPCNamespacePath']],
  [
    'exec-context-load-credentials',
    ['LoadCredential', 'LoadCredentialEncrypted'],
  ],
  ['exec-context-log-extra-fields', ['LogExtraFields']],
  ['exec-context-network-namespace-path', ['NetworkNamespacePath']],
  ['exec-context-pam-name', ['PAMName']],
  ['exec-context-root-verity', ['RootVerity']],
  ['exec-context-std-*-file', ['StandardOutput', 'StandardError']],
  ['exec-context-std-*-file-append', ['StandardOutput', 'StandardError']],
  ['exec-context-std-*-file-truncate', ['StandardOutput', 'StandardError']],
  ['exec-context-std-input-file', ['StandardInput']],
  ['exec-context-syslog-identifier', ['SyslogIdentifier']],
  ['exec-context-temporary-filesystems', ['TemporaryFileSystem']],
  ['exec-context-tty-path', ['TTYPath']],
  ['exec-context-user-namespace-path', ['UserNamespacePath']],
  ['exec-context-utmp-id', ['UtmpIdentifier']],
]);

/** The other items of that kind: no value of a key puts a newline there. */
export const HARMLESS_ITEMS: ReadonlySet<string> = new Set([
  // systemd refuses a unit whose program, user or group has a newline.
  'exec-command-path',
  'exec-context-group',
  'exec-context-user',
  // The type of the key takes no specifier, and the renderer refuses a newline.
  'exec-cgroup-context-bind-iface',
  'exec-cgroup-context-bpf-program',
  'exec-cgroup-context-delegate-subgroup',
  'exec-cgroup-context-device-allow',
  'exec-cgroup-context-io-device-latency-target-usec',
  'exec-cgroup-context-io-device-limit-*',
  'exec-cgroup-context-io-device-weight',
  'exec-cgroup-context-restrict-network-interfaces',
  'exec-context-apparmor-profile',
  'exec-context-import-credentials',
  'exec-context-log-filter-allowed-patterns',
  'exec-context-log-filter-denied-patterns',
  'exec-context-log-namespace',
  'exec-context-private-hostname',
  'exec-context-restrict-filesystems',
  'exec-context-root-hash-path',
  'exec-context-root-hash-sig-path',
  'exec-context-selinux-context',
  'exec-context-set-credentials',
  'exec-context-smack-process-label',
  'exec-context-std-*-fd-name',
  'exec-context-std-error-fd-name',
  'exec-context-std-input-fd-name',
  'exec-context-std-output-fd-name',
  // The manager makes the text, or it is the name of the unit, which is escaped.
  'exec-parameters-cgroup-path',
  'exec-parameters-confirm-spawn',
  'exec-parameters-fallback-smack-process-label',
  'exec-parameters-invocation-id-string',
  'exec-parameters-notify-socket',
  'exec-parameters-prefix-directories-*',
  'exec-parameters-received-credentials-directory',
  'exec-parameters-received-encrypted-credentials-directory',
  'exec-parameters-unit-id',
  'exec-runtime-ephemeral-copy',
  'exec-runtime-id',
  'exec-runtime-tmp-dir',
  'exec-runtime-var-tmp-dir',
]);
