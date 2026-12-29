import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { ServiceFile, type ServiceSection } from './service-file.ts';
import type { ServiceName } from './service.ts';
import { specified } from './values.ts';

const TRUE = ['/bin/true'] as const;

function service(name: ServiceName, Service: ServiceSection<'any'>) {
  return new ServiceFile({ manager: 'any', name, Service });
}

void test('a service file has the name, the manager and the text of its definition', () => {
  const file = new ServiceFile({
    manager: 'system',
    name: 'com.example.worker@.service',
    Install: { DefaultInstance: 'main', WantedBy: ['multi-user.target'] },
    Service: {
      User: 'worker',
      Type: 'exec',
      Restart: 'always',
      RestartSteps: 5,
      RestartMaxDelaySec: '1min',
      ExecStart: ['/srv/worker', '--queue', specified`%i`],
    },
    Unit: { Description: 'Worker', After: ['db.service'] },
  });

  assert.equal(file.name, 'com.example.worker@.service');
  assert.equal(file.manager, 'system');
  assert.equal(
    file.text,
    `[Unit]
After=db.service
Description=Worker

[Service]
ExecStart="/srv/worker" "--queue" "%i"
Restart=always
RestartMaxDelaySec=1min
RestartSteps=5
Type=exec
User=worker

[Install]
DefaultInstance=main
WantedBy=multi-user.target
`,
  );
});

void test('a name with a "/" is a RangeError, because systemd has no such name', () => {
  assert.throws(
    () => service('a/b.service', { Type: 'exec', ExecStart: TRUE }),
    RangeError,
  );
});
