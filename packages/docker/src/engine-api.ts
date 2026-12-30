// The bodies and answers of the Engine API, with the names of its reference
// (https://docs.docker.com/reference/api/engine/), or of Moby where it gives
// none. VolumeInspect is the volume, because Volume is the handle. Types only.

/** The answer of GET /info. Each field is optional, as in the reference. */
export interface SystemInfo {
  ID?: string;
  Name?: string;
  ServerVersion?: string;
  OperatingSystem?: string;
  OSType?: string;
  Architecture?: string;
  KernelVersion?: string;
  NCPU?: number;
  MemTotal?: number;
  Containers?: number;
  ContainersRunning?: number;
  ContainersPaused?: number;
  ContainersStopped?: number;
  Images?: number;
  Driver?: string;
  DockerRootDir?: string;
  Labels?: string[];
  /** The time of the engine clock, in RFC 3339 with nanoseconds. */
  SystemTime?: string;
}

/** One published binding of a port, as the reference names it. */
export interface PortBinding {
  HostIp?: string;
  HostPort?: string;
}

/** The configuration of a container that does not depend on the host. */
export interface ContainerConfig {
  Hostname?: string;
  Domainname?: string;
  User?: string;
  AttachStdin?: boolean;
  AttachStdout?: boolean;
  AttachStderr?: boolean;
  ExposedPorts?: Record<string, Record<string, never>>;
  Tty?: boolean;
  OpenStdin?: boolean;
  StdinOnce?: boolean;
  Env?: string[];
  Cmd?: string[];
  Healthcheck?: {
    Test?: string[];
    Interval?: number;
    Timeout?: number;
    Retries?: number;
    StartPeriod?: number;
    StartInterval?: number;
  };
  Image?: string;
  Volumes?: Record<string, Record<string, never>>;
  WorkingDir?: string;
  Entrypoint?: string[];
  NetworkDisabled?: boolean;
  Labels?: Record<string, string>;
  StopSignal?: string;
  StopTimeout?: number;
}

/** A mount of a container, as HostConfig.Mounts takes it. */
export interface Mount {
  Target?: string;
  Source?: string;
  Type?: 'bind' | 'volume' | 'tmpfs' | 'npipe' | 'cluster' | 'image';
  ReadOnly?: boolean;
  Consistency?: string;
  BindOptions?: {
    Propagation?: string;
    /** Leaves out what is mounted below the source. */
    NonRecursive?: boolean;
    CreateMountpoint?: boolean;
    ReadOnlyNonRecursive?: boolean;
    ReadOnlyForceRecursive?: boolean;
  };
  VolumeOptions?: {
    NoCopy?: boolean;
    Labels?: Record<string, string>;
    Subpath?: string;
  };
  TmpfsOptions?: { SizeBytes?: number; Mode?: number };
}

/** A device of the host in the container, as HostConfig.Devices takes it. */
export interface DeviceMapping {
  PathOnHost?: string;
  PathInContainer?: string;
  /** Such as `rwm`: read, write, mknod. */
  CgroupPermissions?: string;
}

/** A request for devices to a device driver, such as the GPUs of `docker run --gpus`. */
export interface DeviceRequest {
  Driver?: string;
  /** -1 for each device. */
  Count?: number;
  DeviceIDs?: string[];
  /** An OR list of AND lists, such as [['gpu']]. */
  Capabilities?: string[][];
  Options?: Record<string, string>;
}

/** A resource limit of the container, such as `nofile`. The reference gives the item of HostConfig.Ulimits no name; Moby names it Ulimit. */
export interface Ulimit {
  Name?: string;
  Soft?: number;
  Hard?: number;
}

/** The platform of an image, as the OCI image index describes it. */
export interface OCIPlatform {
  /** Such as `amd64` or `arm64`. */
  architecture?: string;
  /** Such as `linux` or `windows`. */
  os?: string;
  'os.version'?: string;
  'os.features'?: string[];
  /** Such as `v8` for `arm64`. */
  variant?: string;
}

/**
 * The configuration of a container that depends on the host. Each field has
 * the name and the type of the Engine API reference at API 1.44, the lowest
 * version of the package. A field comes into this type when a caller needs it.
 */
export interface HostConfig {
  Binds?: string[];
  Mounts?: Mount[];
  NetworkMode?: string;
  PortBindings?: Record<string, PortBinding[]>;
  PublishAllPorts?: boolean;
  RestartPolicy?: {
    Name?: '' | 'no' | 'always' | 'unless-stopped' | 'on-failure';
    MaximumRetryCount?: number;
  };
  AutoRemove?: boolean;
  Memory?: number;
  /** Memory and swap together, in bytes; -1 for no limit on swap. It needs `Memory`. */
  MemorySwap?: number;
  /** 0 to 100: how much the kernel swaps out the anonymous pages of the container. */
  MemorySwappiness?: number;
  NanoCpus?: number;
  /** The CPUs that the container can use, such as `0-3` or `0,1`. */
  CpusetCpus?: string;
  Ulimits?: Ulimit[];
  Devices?: DeviceMapping[];
  DeviceRequests?: DeviceRequest[];
  /** Kernel parameters, such as { 'net.ipv4.ip_forward': '1' }. */
  Sysctls?: Record<string, string>;
  /** The OCI runtime, such as `runc`, or a runtime that the engine names in its configuration. */
  Runtime?: string;
  Dns?: string[];
  /** `none`, `private`, `shareable`, `container:<name|id>` or `host`. */
  IpcMode?: string;
  /** `container:<name|id>` for the process namespace of another container, or `host`. */
  PidMode?: string;
  CpuShares?: number;
  Privileged?: boolean;
  ReadonlyRootfs?: boolean;
  CapAdd?: string[];
  CapDrop?: string[];
  ExtraHosts?: string[];
  Init?: boolean;
  ShmSize?: number;
  Tmpfs?: Record<string, string>;
  SecurityOpt?: string[];
  UsernsMode?: string;
  PidsLimit?: number;
  /** The log driver of the container, such as `json-file` or `local`, and its options. */
  LogConfig?: { Type?: string; Config?: Record<string, string> };
}

/** The settings of a container on one network. */
export interface EndpointSettings {
  Aliases?: string[];
  Links?: string[];
  NetworkID?: string;
  EndpointID?: string;
  Gateway?: string;
  IPAddress?: string;
  MacAddress?: string;
  DriverOpts?: Record<string, string>;
  DNSNames?: string[];
}

/** The networks that a create connects the container to. */
export interface NetworkingConfig {
  EndpointsConfig?: Record<string, EndpointSettings>;
}

/** The body of POST /containers/create, as container.CreateRequest of Moby names it. */
export type ContainerCreateRequest = ContainerConfig & {
  HostConfig?: HostConfig;
  NetworkingConfig?: NetworkingConfig;
};

/** The answer of POST /containers/create. */
export interface ContainerCreateResponse {
  Id: string;
  Warnings: string[];
}

export interface ContainerState {
  Status?:
    | 'created'
    | 'running'
    | 'paused'
    | 'restarting'
    | 'removing'
    | 'exited'
    | 'dead';
  Running?: boolean;
  Paused?: boolean;
  Restarting?: boolean;
  OOMKilled?: boolean;
  Dead?: boolean;
  Pid?: number;
  ExitCode?: number;
  Error?: string;
  StartedAt?: string;
  FinishedAt?: string;
  Health?: { Status?: 'none' | 'starting' | 'healthy' | 'unhealthy' };
}

/** A mount of a container, as an inspect gives it. */
export interface MountPoint {
  Type?: string;
  Name?: string;
  Source?: string;
  Destination?: string;
  Driver?: string;
  Mode?: string;
  RW?: boolean;
  Propagation?: string;
}

/** The answer of GET /containers/{id}/json. */
export interface ContainerInspectResponse {
  Id: string;
  Created?: string;
  Path?: string;
  Args?: string[];
  State?: ContainerState;
  Image?: string;
  Name?: string;
  RestartCount?: number;
  /** The execs of the container that did not end, also one that never started; null for none. The engine keeps them in memory, so its restart forgets them. */
  ExecIDs?: string[] | null;
  Platform?: string;
  HostConfig?: HostConfig;
  Mounts?: MountPoint[];
  Config?: ContainerConfig;
  NetworkSettings?: {
    /** null for an exposed port that is not published. */
    Ports?: Record<string, PortBinding[] | null>;
    Networks?: Record<string, EndpointSettings>;
  };
}

/** One container of GET /containers/json. */
export interface ContainerSummary {
  Id: string;
  Names?: string[];
  Image?: string;
  ImageID?: string;
  Command?: string;
  Created?: number;
  Ports?: {
    IP?: string;
    PrivatePort: number;
    PublicPort?: number;
    Type: 'tcp' | 'udp' | 'sctp';
  }[];
  Labels?: Record<string, string>;
  State?: ContainerState['Status'];
  Status?: string;
  Mounts?: MountPoint[];
}

/** One reading of what a container uses, the answer of GET /containers/{id}/stats. */
export interface ContainerStatsResponse {
  cpu_stats: {
    cpu_usage: {
      /** The CPU time of all processes of the container since its start, in nanoseconds; 0 when it does not run. */
      total_usage: number;
    };
  };
}

/** The answer of POST /containers/{id}/wait. */
export interface ContainerWaitResponse {
  StatusCode: number;
  Error?: { Message?: string } | null;
}

/** The answer of GET /images/{name}/json. */
export interface ImageInspect {
  Id: string;
  RepoTags?: string[];
  RepoDigests?: string[];
  Created?: string;
  /** The comment of a commit or an import. */
  Comment?: string;
  Architecture?: string;
  Variant?: string;
  Os?: string;
  Size?: number;
  Config?: ContainerConfig;
  RootFS?: ImageRootFS;
}

export interface ImageRootFS {
  Type?: string;
  /** The digest of each layer with no compression, the base first. */
  Layers?: string[];
}

/** Explicit credentials of a registry, as the X-Registry-Auth header takes them. */
export type AuthConfig =
  | {
      username: string;
      password: string;
      serveraddress?: string;
      email?: string;
    }
  | { identitytoken: string; serveraddress?: string };

/**
 * The body of POST /containers/{id}/exec, without the fields that the package
 * sets: AttachStdin, AttachStdout, AttachStderr and Detach.
 */
export interface ExecConfig {
  Cmd: string[];
  Tty?: boolean;
  /** [height, width] of the TTY. */
  ConsoleSize?: [number, number] | null;
  DetachKeys?: string;
  Env?: string[];
  Privileged?: boolean;
  User?: string;
  WorkingDir?: string;
}

/** The answer of GET /exec/{id}/json. */
export interface ExecInspectResponse {
  ID: string;
  ContainerID?: string;
  Running: boolean;
  /** null while the command runs. */
  ExitCode: number | null;
  /** 0 until the engine starts the process. */
  Pid: number;
  OpenStdin?: boolean;
  OpenStdout?: boolean;
  OpenStderr?: boolean;
  CanRemove?: boolean;
  DetachKeys?: string;
  ProcessConfig?: {
    privileged?: boolean;
    user?: string;
    tty?: boolean;
    entrypoint?: string;
    arguments?: string[];
  };
}

/** One message of GET /events. */
export interface EventMessage {
  Type?:
    | 'builder'
    | 'config'
    | 'container'
    | 'daemon'
    | 'image'
    | 'network'
    | 'node'
    | 'plugin'
    | 'secret'
    | 'service'
    | 'volume';
  /** Such as 'create', 'start', 'die' or 'health_status: healthy'. */
  Action?: string;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
  scope?: 'local' | 'swarm';
  /** Seconds since the Unix epoch. */
  time?: number;
  /** Nanoseconds since the Unix epoch. */
  timeNano?: number;
}

/** The JSON of the header X-Docker-Container-Path-Stat, as container.PathStat of Moby names it. */
export interface ContainerPathStat {
  name: string;
  size: number;
  /** The FileMode of Go: the permission bits, and high bits for the kind of the entry. */
  mode: number;
  mtime: string;
  /** The target of a symlink; '' for each other entry. */
  linkTarget: string;
}

/** A volume, as GET /volumes/{name} gives it. The reference names it Volume, which is the handle in this package; VolumeInspect is the name of its operation. */
export interface VolumeInspect {
  Name: string;
  Driver: string;
  Mountpoint: string;
  CreatedAt?: string;
  Status?: Record<string, unknown>;
  Labels: Record<string, string> | null;
  Scope: 'local' | 'global';
  Options: Record<string, string> | null;
  UsageData?: { Size: number; RefCount: number } | null;
}

/** The body of POST /volumes/create. The engine gives the volume a name when it has none. */
export interface VolumeCreateRequest {
  Name?: string;
  Driver?: string;
  DriverOpts?: Record<string, string>;
  Labels?: Record<string, string>;
}

/** The answer of GET /volumes. */
export interface VolumeListResponse {
  Volumes: VolumeInspect[] | null;
  Warnings: string[] | null;
}

/** The address management of a network. */
export interface IPAM {
  Driver?: string;
  Config?: {
    Subnet?: string;
    IPRange?: string;
    Gateway?: string;
    AuxiliaryAddresses?: Record<string, string>;
  }[];
  Options?: Record<string, string>;
}

/** The body of POST /networks/create. */
export interface NetworkCreateRequest {
  Name: string;
  Driver?: string;
  Scope?: string;
  Internal?: boolean;
  Attachable?: boolean;
  Ingress?: boolean;
  ConfigOnly?: boolean;
  ConfigFrom?: { Network?: string };
  IPAM?: IPAM;
  EnableIPv4?: boolean;
  EnableIPv6?: boolean;
  Options?: Record<string, string>;
  Labels?: Record<string, string>;
}

/** A network, as GET /networks gives each one. */
export interface NetworkSummary {
  Name: string;
  Id: string;
  Created?: string;
  Scope?: string;
  Driver?: string;
  EnableIPv4?: boolean;
  EnableIPv6?: boolean;
  IPAM?: IPAM;
  Internal?: boolean;
  Attachable?: boolean;
  Ingress?: boolean;
  ConfigFrom?: { Network?: string };
  ConfigOnly?: boolean;
  Options?: Record<string, string>;
  Labels?: Record<string, string>;
}

/** A network, as GET /networks/{id} gives it: the summary and the containers that are connected. */
export interface NetworkInspect extends NetworkSummary {
  /** The connected containers, by their IDs. Only a running container has an endpoint. */
  Containers?: Record<
    string,
    {
      Name?: string;
      EndpointID?: string;
      MacAddress?: string;
      IPv4Address?: string;
      IPv6Address?: string;
    }
  >;
}

/** The body of POST /networks/{id}/connect. */
export interface NetworkConnectRequest {
  Container: string;
  EndpointConfig?: EndpointSettings;
}

/** The answer of POST /networks/prune: the names of the networks that the engine deleted. */
export interface NetworkPruneResponse {
  NetworksDeleted: string[];
}

/** One entry of ImagePruneResponse: a name that the engine removed, or an image that it deleted. */
export interface ImageDeleteResponseItem {
  Untagged?: string;
  Deleted?: string;
}

/** The answer of POST /images/prune. SpaceReclaimed is in bytes. */
export interface ImagePruneResponse {
  ImagesDeleted: ImageDeleteResponseItem[];
  SpaceReclaimed: number;
}

/** The image of POST /build, from its `moby.image.id` progress message. */
export interface ImageID {
  ID: string;
}

/** One image of GET /images/json. */
export interface ImageSummary {
  Id: string;
  ParentId: string;
  RepoTags: string[];
  RepoDigests: string[];
  Created: number;
  Size: number;
  SharedSize: number;
  Labels: Record<string, string> | null;
  Containers: number;
}
