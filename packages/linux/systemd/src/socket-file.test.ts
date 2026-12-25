import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DropInFile } from './drop-in-file.ts';
import { ServiceFile } from './service-file.ts';
import { SocketFile, type SocketSection } from './socket-file.ts';
import type { SocketName } from './socket.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { verdicts } from './testing/unit-file-machine.ts';
import { specified } from './values.ts';

const NOT_ACCEPTING =
  'Unit configured for accepting sockets, but sockets are non-accepting. Refusing.';
const NO_ADDRESS =
  'Unit has no Listen setting (ListenStream=, ListenDatagram=, ListenFIFO=, ...). Refusing.';
const NODES =
  'Unit has symlinks set but none or more than one node in the file system. Refusing.';

function socket(name: SocketName, Socket: SocketSection<'any'>) {
  return new SocketFile({ manager: 'any', name, Socket });
}

void test('a socket file has the name, the manager and the text of its definition', () => {
  const file = new SocketFile({
    manager: 'any',
    name: 'com.example.echo.socket',
    Install: { WantedBy: ['sockets.target'] },
    Socket: {
      SocketMode: 0o600,
      MaxConnections: 16,
      Listen: [
        { ListenStream: specified`%t/echo.sock` },
        { ListenStream: '127.0.0.1:7007' },
      ],
      Accept: true,
    },
    Unit: { Description: 'Echo' },
  });

  assert.equal(file.name, 'com.example.echo.socket');
  assert.equal(file.manager, 'any');
  assert.equal(
    file.text,
    `[Unit]
Description=Echo

[Socket]
Accept=true
ListenStream=%t/echo.sock
ListenStream=127.0.0.1:7007
MaxConnections=16
SocketMode=0600

[Install]
WantedBy=sockets.target
`,
  );

  const system = new SocketFile({
    manager: 'system',
    name: 'a.socket',
    Socket: { Listen: [{ ListenStream: 80 }] },
  });
  assert.equal(system.manager, 'system');
});

void test('a name that systemd does not take, or of another unit type, is a RangeError', () => {
  assert.throws(
    () => socket('a b.socket', { Listen: [{ ListenStream: 80 }] }),
    RangeError,
  );
  assert.throws(
    () =>
      new SocketFile({
        manager: 'any',
        // @ts-expect-error A socket file has the name of a socket.
        name: 'a.service',
        Socket: { Listen: [{ ListenStream: 80 }] },
      }),
    RangeError,
  );
});

/** Each shape that the types allow. */
const TAKEN = [
  socket('kinds.socket', {
    Listen: [
      { ListenStream: 7001 },
      { ListenDatagram: '@kinds' },
      { ListenSequentialPacket: '/run/kinds' },
      { ListenFIFO: '/run/kinds.fifo' },
      { ListenNetlink: 'kobject-uevent 1' },
      { ListenSpecial: '/dev/null' },
      { ListenMessageQueue: '/kinds' },
      { ListenUSBFunction: '/srv/usb' },
    ],
  }),
  socket('addresses.socket', {
    Listen: [
      { ListenStream: '[::]:7021' },
      { ListenStream: '[fe80::1]:7022%lo' },
      { ListenDatagram: '[fe80::1]:7023%1' },
      { ListenStream: 'vsock:2:7024' },
      { ListenStream: 'vsock::7025' },
      { ListenStream: 'vsock:host:7026' },
      { ListenDatagram: 'vsock:2:7027' },
      { ListenDatagram: 'vsock::7028' },
    ],
  }),
  socket('one.socket', {
    Listen: [{ ListenDatagram: '/run/one' }],
    Accept: false,
    Service: 'one-job.service',
    DeferTrigger: 'patient',
    DeferTriggerMaxSec: 5,
  }),
  socket('accept.socket', {
    Listen: [
      { ListenStream: '/run/accept' },
      { ListenSequentialPacket: '@accept' },
    ],
    Accept: true,
    MaxConnections: 1,
    MaxConnectionsPerSource: 1,
  }),
  socket('special.socket', {
    Listen: [{ ListenStream: '/run/special' }, { ListenSpecial: '/dev/null' }],
    Writable: true,
  }),
  socket('read-only.socket', {
    Listen: [{ ListenStream: '/run/read-only' }],
    Writable: false,
  }),
  socket('flush.socket', {
    Listen: [{ ListenStream: '/run/flush' }],
    FlushPending: true,
  }),
  socket('queue.socket', {
    Listen: [{ ListenStream: '/run/queue' }, { ListenMessageQueue: '/queue' }],
    MessageQueueMaxMessages: 3,
    MessageQueueMessageSize: 16,
  }),
  socket('links-stream.socket', {
    Listen: [{ ListenStream: '/run/a' }, { ListenStream: 7002 }],
    Symlinks: ['/run/b', '/run/c'],
  }),
  socket('links-datagram.socket', {
    Listen: [{ ListenDatagram: '/run/a' }, { ListenStream: '@links' }],
    Symlinks: ['/run/b'],
  }),
  socket('links-packet.socket', {
    Listen: [{ ListenSequentialPacket: '/run/a' }],
    Symlinks: ['/run/b'],
  }),
  socket('links-fifo.socket', {
    Listen: [
      { ListenFIFO: specified`%t/a` },
      { ListenMessageQueue: '/a' },
      { ListenSpecial: '/dev/null' },
    ],
    Symlinks: ['/run/b'],
  }),
  socket('links-specified.socket', {
    Listen: [{ ListenStream: specified`%t/a` }],
    Symlinks: ['/run/b'],
  }),
  socket('pipe.socket', {
    Listen: [{ ListenStream: '/run/pipe' }, { ListenFIFO: '/run/pipe.fifo' }],
    PipeSize: '64K',
  }),
  ...(
    [
      ['sctp', { ListenStream: 7010 }],
      ['mptcp', { ListenStream: '[::1]:7011' }],
      ['udplite', { ListenDatagram: '127.0.0.1:7012' }],
      ['sctp', { ListenStream: specified`%j.0.0.1:7013` }],
    ] as const
  ).map(([SocketProtocol, address], index) =>
    socket(`uses-protocol-${index}.socket`, {
      Listen: [{ ListenStream: '/run/uses' }, address],
      SocketProtocol,
    }),
  ),
  new SocketFile({
    manager: 'system',
    name: 'system.socket',
    Socket: {
      Listen: [{ ListenStream: '/run/system' }],
      User: 'daemon',
      ExecStartPre: [['/bin/true']],
    },
  }),
];

/** No literal in a call, where TypeScript refuses each key that the type does not name. */
const ACCEPT_SERVICE = {
  Listen: [{ ListenStream: '/run/a' }],
  Accept: true,
  Service: 'one-job.service',
} as const;

/** What does not compile, and what systemd says about it. */
const REFUSED = [
  {
    // @ts-expect-error A socket has an address.
    file: socket('none.socket', { SocketMode: 0o600 }),
    says: NO_ADDRESS,
  },
  {
    file: socket('empty.socket', {
      // @ts-expect-error The list has one or more.
      Listen: [],
    }),
    says: NO_ADDRESS,
  },
  {
    file: socket('accept-datagram.socket', {
      // @ts-expect-error A datagram socket has no connections.
      Listen: [{ ListenStream: '/run/a' }, { ListenDatagram: '/run/b' }],
      Accept: true,
    }),
    says: NOT_ACCEPTING,
  },
  {
    file: socket('accept-fifo.socket', {
      // @ts-expect-error A FIFO has none.
      Listen: [{ ListenFIFO: '/run/a' }],
      Accept: true,
    }),
    says: NOT_ACCEPTING,
  },
  {
    file: socket('accept-service.socket', {
      Listen: [{ ListenStream: '/run/a' }],
      Accept: true,
      // @ts-expect-error Each connection has an instance of the template of the name.
      Service: 'one-job.service',
    }),
    says: 'Explicit service configuration for accepting socket units not supported. Refusing.',
  },
  {
    // @ts-expect-error The same for keys that come from a variable.
    file: socket('accept-service-variable.socket', ACCEPT_SERVICE),
    says: 'Explicit service configuration for accepting socket units not supported. Refusing.',
  },
  {
    // @ts-expect-error systemd takes each connection at once.
    file: socket('accept-defer.socket', {
      Listen: [{ ListenStream: '/run/a' }],
      Accept: true,
      DeferTrigger: true,
    }),
    says: 'Socket unit is configured to be accepting with DeferTrigger= enabled. Refusing.',
  },
  {
    file: socket('pids.socket', {
      Listen: [{ ListenStream: '/run/a' }],
      // @ts-expect-error Only a service has processes with their own PID namespace.
      PrivatePIDs: true,
    }),
    says: 'PrivatePIDs= setting is only supported for service units. Refusing.',
  },
];

function links(name: SocketName, ...Listen: SocketSection<'any'>['Listen']) {
  return { file: socket(name, { Listen, Symlinks: ['/run/l'] }), says: NODES };
}

/** What compiles, because no type can say it, and what systemd says when it refuses the unit. */
const REFUSED_VALUES = [
  {
    file: socket('max-0.socket', {
      Listen: [{ ListenStream: '/run/a' }],
      Accept: true,
      MaxConnections: 0,
    }),
    says: 'MaxConnection= setting too small. Refusing.',
  },
  links('links-port.socket', { ListenStream: 80 }),
  links('links-abstract.socket', { ListenDatagram: '@a' }),
  links(
    'links-other.socket',
    { ListenMessageQueue: '/a' },
    { ListenSpecial: '/dev/null' },
    { ListenUSBFunction: '/srv/usb' },
    { ListenNetlink: 'audit' },
  ),
  links(
    'links-two.socket',
    { ListenFIFO: specified`%t/a` },
    { ListenSequentialPacket: '/run/b' },
  ),
  links(
    'links-same.socket',
    { ListenStream: '/run/a' },
    { ListenStream: specified`/run/%p` },
  ),
];

/** What does not compile, and systemd takes without a word, though systemd.socket(5) says that it has no effect or is not allowed. */
const SILENT = [
  // @ts-expect-error With one service for all, systemd counts no connections.
  socket('max-alone.socket', {
    Listen: [{ ListenStream: '/run/a' }],
    MaxConnections: 5,
  }),
  // @ts-expect-error The same for the connections of one source.
  socket('max-source-alone.socket', {
    Listen: [{ ListenStream: '/run/a' }],
    MaxConnectionsPerSource: 5,
  }),
  // @ts-expect-error There is no trigger to defer.
  socket('defer-max.socket', {
    Listen: [{ ListenStream: '/run/a' }],
    DeferTriggerMaxSec: 5,
  }),
  // @ts-expect-error `false` defers no trigger either.
  socket('defer-false.socket', {
    Listen: [{ ListenStream: '/run/a' }],
    DeferTrigger: false,
    DeferTriggerMaxSec: 5,
  }),
  // @ts-expect-error Each connection has its own service, and no buffer to clear after it.
  socket('accept-flush.socket', {
    Listen: [{ ListenStream: '/run/a' }],
    Accept: true,
    FlushPending: true,
  }),
  // @ts-expect-error A message queue has both limits or none.
  socket('queue-messages.socket', {
    Listen: [{ ListenMessageQueue: '/a' }],
    MessageQueueMaxMessages: 3,
  }),
  // @ts-expect-error The other half of the pair.
  socket('queue-size.socket', {
    Listen: [{ ListenMessageQueue: '/a' }],
    MessageQueueMessageSize: 16,
  }),
];

void test('XAttrAccept compiles only with a service for each connection', () => {
  const Listen: [{ ListenStream: '/run/a' }] = [{ ListenStream: '/run/a' }];
  const XAttrAccept = { 'user.a': 'b' };
  const { text } = socket('a.socket', { Listen, Accept: true, XAttrAccept });
  const refused = () => [
    // @ts-expect-error With one service for all, systemd accepts no connection that could get it.
    socket('b.socket', { Listen, XAttrAccept }),
    // @ts-expect-error The same, said in full.
    socket('c.socket', { Listen, Accept: false, XAttrAccept }),
  ];

  assert.match(text, /^XAttrAccept=/m);
  assert.equal(typeof refused, 'function');
});

void test('the interface of an IPv6 address is literal in a plain text, and its "%" is "%%" in a template', () => {
  const plain = socket('a.socket', {
    Listen: [{ ListenStream: '[fe80::1]:80%eth0' }],
  });
  const template = socket('a.socket', {
    Listen: [{ ListenStream: specified`[fe80::1]:80%%${'eth0'}` }],
  });

  assert.equal(plain.text, '[Socket]\nListenStream=[fe80::1]:80%%eth0\n');
  assert.equal(template.text, plain.text);
});

void test('a text that is no address of systemd.socket(5) does not compile', () => {
  const reported = () => [
    // @ts-expect-error An IPv6 address has a port.
    socket('a.socket', { Listen: [{ ListenStream: '[::1]' }] }),
    // @ts-expect-error A name is no address.
    socket('a.socket', { Listen: [{ ListenStream: 'localhost' }] }),
  ];
  const changed = [
    () =>
      // @ts-expect-error systemd drops the "-dgram", and makes a stream socket.
      socket('a.socket', { Listen: [{ ListenStream: 'vsock-dgram:2:80' }] }),
    () =>
      socket('a.socket', {
        // @ts-expect-error The same for "-seqpacket", which no key has.
        Listen: [{ ListenStream: 'vsock-seqpacket:2:80' }],
      }),
    () =>
      // @ts-expect-error The other way around, it makes a datagram socket.
      socket('a.socket', { Listen: [{ ListenDatagram: 'vsock-stream:2:80' }] }),
  ];

  assert.equal(typeof reported, 'function');
  assert.equal(changed.length, 3);
  for (const call of changed)
    assert.throws(call, {
      name: 'RangeError',
      message:
        /^Listen(?:Stream|Datagram) of \[Socket\]: systemd takes the type of the socket from the key, and drops the one in the address$/,
    });
});

/** What compiles, and systemd ignores with a message. */
const REPORTED = [
  {
    MaxConnections: -1,
    says: 'Failed to parse MaxConnections=-1, ignoring: Numerical result out of range',
  },
  {
    MaxConnections: 1.5,
    says: 'Failed to parse MaxConnections=1.5, ignoring: Invalid argument',
  },
].map(({ MaxConnections, says }, index) => ({
  file: socket(`reported-${index}.socket`, {
    Listen: [{ ListenStream: '/run/a' }],
    Accept: true,
    MaxConnections,
  }),
  says: `4: ${says}`,
}));

interface Ignored {
  name: string;
  Socket: Extract<SocketSection<'any'>, { Accept?: false }>;
  message: string;
  keys: string;
}
/** What the constructor refuses, and the same keys as text. systemd says nothing about them when it loads the unit. */
const IGNORED: Ignored[] = [
  {
    name: 'writable.socket',
    Socket: {
      Listen: [{ ListenStream: '/run/a' }, { ListenFIFO: '/run/b' }],
      Writable: true,
    },
    message:
      'Writable of [Socket]: systemd ignores it when Listen has no ListenSpecial',
    keys: 'ListenStream=/run/a\nListenFIFO=/run/b\nWritable=true',
  },
  {
    name: 'queue-none.socket',
    Socket: {
      Listen: [{ ListenStream: '/run/a' }, { ListenFIFO: '/run/b' }],
      MessageQueueMaxMessages: 3,
      MessageQueueMessageSize: 16,
    },
    message:
      'MessageQueueMaxMessages and MessageQueueMessageSize of [Socket]: systemd ignores them when Listen has no ListenMessageQueue',
    keys: 'ListenStream=/run/a\nListenFIFO=/run/b\nMessageQueueMaxMessages=3\nMessageQueueMessageSize=16',
  },
  {
    name: 'pipe-none.socket',
    Socket: { Listen: [{ ListenStream: '/run/a' }], PipeSize: '64K' },
    message:
      'PipeSize of [Socket]: systemd ignores it when Listen has no ListenFIFO',
    keys: 'ListenStream=/run/a\nPipeSize=64K',
  },
  ...(
    [
      ['sctp', 'ListenStream', '/run/a'],
      ['mptcp', 'ListenStream', '@a'],
      ['mptcp', 'ListenDatagram', '127.0.0.1:7005'],
      ['udplite', 'ListenStream', '127.0.0.1:7006'],
    ] as const
  ).map(([SocketProtocol, key, address], index): Ignored => ({
    name: `protocol-${index}.socket`,
    Socket: {
      Listen: [
        key === 'ListenStream'
          ? { ListenStream: address }
          : { ListenDatagram: address },
      ],
      SocketProtocol,
    },
    message: `SocketProtocol of [Socket]: systemd uses ${SocketProtocol} only for a ${SocketProtocol === 'udplite' ? 'ListenDatagram' : 'ListenStream'} with a port of the internet protocol. 263 ignores it for another one, and 259 cannot open the socket`,
    keys: `${key}=${address}\nSocketProtocol=${SocketProtocol}`,
  })),
  {
    name: 'protocol-vsock.socket',
    Socket: {
      Listen: [{ ListenStream: 'vsock:2:7007' }],
      SocketProtocol: 'sctp',
    },
    message:
      'SocketProtocol of [Socket]: systemd uses sctp only for a ListenStream with a port of the internet protocol. 263 ignores it for another one, and 259 cannot open the socket',
    keys: 'ListenStream=vsock:2:7007\nSocketProtocol=sctp',
  },
];

void test.each(IGNORED, ({ name, Socket, message }) =>
  test(`the values of ${name} are a RangeError that names the key, also in a drop-in that resets Listen, and are written where the drop-in adds to addresses that nobody sees here`, () => {
    const { Listen, ...uses } = Socket;
    const dropIn = {
      manager: 'any',
      unit: 'a.socket',
      name: '1.conf',
    } as const;

    assert.throws(() => socket('a.socket', Socket), {
      name: 'RangeError',
      message,
    });
    assert.throws(
      () =>
        new DropInFile({
          ...dropIn,
          Socket: { ...uses, Listen: { reset: true, then: Listen } },
        }),
      { name: 'RangeError', message },
    );
    const unseen = [
      { ...uses, Listen },
      uses,
      { ...uses, Listen: { reset: true } } as const,
    ].map((keys) => new DropInFile({ ...dropIn, Socket: keys }).text);
    assert.deepEqual(
      unseen.map((text) => text.startsWith('[Socket]\n')),
      [true, true, true],
    );
  }),
);

void test.each(
  [{ MessageQueueMaxMessages: 3 }, { MessageQueueMessageSize: 16 }] as const,
  (half) =>
    test(`a drop-in with a new list of addresses takes ${Object.keys(half).join()} alone only with a ListenMessageQueue`, () => {
      const dropIn = (
        address: { ListenStream: '/run/a' } | { ListenMessageQueue: '/a' },
      ) =>
        new DropInFile({
          manager: 'any',
          unit: 'a.socket',
          name: '1.conf',
          Socket: { ...half, Listen: { reset: true, then: [address] } },
        });

      assert.match(
        dropIn({ ListenMessageQueue: '/a' }).text,
        /^MessageQueueM/m,
      );
      assert.throws(() => dropIn({ ListenStream: '/run/a' }), {
        name: 'RangeError',
        message:
          'MessageQueueMaxMessages and MessageQueueMessageSize of [Socket]: systemd ignores them when Listen has no ListenMessageQueue',
      });
    }),
);

void test('a socket that accepts connections does not compile with Writable, because it has no special file', () => {
  assert.throws(
    () =>
      // @ts-expect-error Only a ListenStream and a ListenSequentialPacket have connections.
      socket('a.socket', {
        Listen: [{ ListenStream: '/run/a' }],
        Accept: true,
        Writable: true,
      }),
    RangeError,
  );
});

void test('a socket that accepts connections does not compile with the size of a message queue, because it has no queue', () => {
  assert.throws(
    () =>
      // @ts-expect-error Only a ListenStream and a ListenSequentialPacket have connections.
      socket('a.socket', {
        Listen: [{ ListenStream: '/run/a' }],
        Accept: true,
        MessageQueueMaxMessages: 3,
        MessageQueueMessageSize: 16,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      // @ts-expect-error The same for the size alone.
      socket('a.socket', {
        Listen: [{ ListenStream: '/run/a' }],
        Accept: true,
        MessageQueueMessageSize: 16,
      }),
    RangeError,
  );
});

void test('a socket that accepts connections does not compile with what only a FIFO or a datagram uses', () => {
  const Listen: [{ ListenStream: 80 }] = [{ ListenStream: 80 }];

  assert.throws(
    () =>
      // @ts-expect-error A FIFO has no connections.
      socket('a.socket', { Listen, Accept: true, PipeSize: 4096 }),
    RangeError,
  );
  assert.throws(
    () =>
      // @ts-expect-error A datagram socket has no connections.
      socket('a.socket', { Listen, Accept: true, SocketProtocol: 'udplite' }),
    RangeError,
  );
});

void test('an address outside the list does not compile', () => {
  const refused = () =>
    socket('a.socket', {
      Listen: [{ ListenStream: 80 }],
      // @ts-expect-error The order of the addresses would be lost.
      ListenDatagram: 80,
    });

  assert.equal(typeof refused, 'function');
});

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} loads each socket of the types, and refuses or ignores the rest`, async (t) => {
    // Arrange
    const silent = [...TAKEN, ...SILENT].map(({ name, text }) => ({
      name,
      text,
      says: [],
    }));
    const ignored = [
      ...IGNORED.map(({ name, keys }) => ({
        name,
        text: `[Socket]\n${keys}\n`,
        says: [],
      })),
      ...REPORTED.map(({ file: { name, text }, says }) => ({
        name,
        text,
        says: [says],
      })),
    ];
    const loaded = [...silent, ...ignored];
    const refused = [...REFUSED, ...REFUSED_VALUES];
    const files = [...loaded, ...refused.map(({ file }) => file)];
    // `verify` complains about a socket whose service is not there.
    const services = [
      'one-job.service',
      ...loaded.flatMap(({ name }) => [
        name.replace('.socket', '.service'),
        name.replace('.socket', '@.service'),
      ]),
    ].map((name) => ({ name, text: '[Service]\nExecStart=/bin/true\n' }));
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, [...files, ...services]);

    // Act
    const answers = await verdicts(machine, files);

    // Assert
    assert.deepEqual(answers, [
      ...loaded.map(({ name, says }) => ({ name, says, state: 'loaded' })),
      ...refused.map(({ file: { name }, says }) => ({
        name,
        says: [says],
        state: 'bad-setting',
      })),
    ]);
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`systemd ${distribution.release} gives a service its sockets in the order of the list, and each connection an instance of a template`, async (t) => {
    // Arrange
    const files = [
      socket('order.socket', {
        Listen: [
          { ListenStream: '/run/order/1' },
          { ListenFIFO: '/run/order/2' },
          { ListenDatagram: '/run/order/3' },
          { ListenStream: '/run/order/4' },
          { ListenSequentialPacket: '/run/order/5' },
        ],
      }),
      new ServiceFile({
        manager: 'any',
        name: 'order.service',
        Service: {
          Type: 'oneshot',
          ExecStart: [
            [
              '/usr/bin/perl',
              '-MSocket',
              '-e',
              String.raw`for my $n (3 .. 2 + $ENV{LISTEN_FDS}) { open(my $f, "+<&=", $n) or die; my $s = getsockname($f); print $s ? sockaddr_un($s) : readlink("/proc/self/fd/$n"), "\n" }`,
            ],
          ],
          StandardOutput: { file: '/run/order.txt' },
        },
      }),
      socket('each.socket', {
        Listen: [{ ListenStream: '127.0.0.1:7007' }],
        Accept: true,
      }),
      new ServiceFile({
        manager: 'any',
        name: 'each@.service',
        Service: {
          Type: 'oneshot',
          ExecStart: [['/bin/sh', '-c', 'echo connected']],
          StandardOutput: 'socket',
          StandardInput: 'socket',
        },
      }),
    ];
    await using machine = await startMachine(distribution, t.signal);
    await loadUnitFiles(machine, SYSTEM_MANAGER, files);

    // Act
    const order = await machine.exec({
      Cmd: [
        'sh',
        '-c',
        'systemctl start order.socket && systemctl start order.service && cat /run/order.txt',
      ],
      ...ROOT,
    });
    const connection = await machine.exec({
      Cmd: [
        'bash',
        '-c',
        'systemctl start each.socket && exec 3<>/dev/tcp/127.0.0.1/7007 && timeout 20 cat <&3',
      ],
      ...ROOT,
    });

    // Assert
    assert.equal(
      order.output,
      '/run/order/1\n/run/order/2\n/run/order/3\n/run/order/4\n/run/order/5\n',
    );
    assert.equal(connection.output, 'connected\n');
  }),
);

void test('a file for any manager does not compile with what only the system manager does', () => {
  const refused = () =>
    socket('a.socket', {
      Listen: [{ ListenStream: 80 }],
      // @ts-expect-error A user manager takes the key and cannot do it.
      User: 'nobody',
    });

  assert.equal(typeof refused, 'function');
});
