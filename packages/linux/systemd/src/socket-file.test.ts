import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DropInFile } from './drop-in-file.ts';
import { ServiceFile } from './service-file.ts';
import { SocketFile, type SocketSection } from './socket-file.ts';
import type { SocketName } from './socket.ts';
import {
  DEBIAN,
  ROOT,
  SYSTEM_MANAGER,
  loadUnitFiles,
  startMachine,
} from './testing/machine.ts';
import { specified } from './values.ts';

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
/** What the constructor refuses, and the same keys as text. systemd says nothing about them when it loads the unit. */

void test('a SocketProtocol that no address uses is a RangeError that names the key, also in a drop-in that resets Listen, and is written where the drop-in adds to addresses that nobody sees here', () => {
  const Socket = {
    Listen: [{ ListenStream: '/run/a' }],
    SocketProtocol: 'sctp',
  } as const;
  const message =
    'SocketProtocol of [Socket]: systemd uses sctp only for a ListenStream with a port of the internet protocol. 263 ignores it for another one, and 259 cannot open the socket';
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
});

void test('systemd gives a service its sockets in the order of the list, and each connection an instance of a template', async (t) => {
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
  await using machine = await startMachine(DEBIAN, t.signal);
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
});
