import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { assignments } from './assignment.ts';

/** Values that systemd 263 or 259 writes into its own file in a way that it does not read back. */
const LOST: { key: string; value: unknown }[] = [
  { key: 'ConfigurationDirectory', value: ['secret\na'] },
  { key: 'ExecStartPre', value: [['/bin/secret', '$']] },
  { key: 'RestrictNamespaces', value: true },
];

void test.each(LOST, ({ key, value }) =>
  test(`${key} from ${JSON.stringify(value)}, which a reload of the manager would change, is a RangeError with the key and without the value`, () => {
    const call = () => assignments('Service', { [key]: value });

    assert.throws(call, (error) => {
      assert.ok(error instanceof RangeError);
      assert.ok(error.message.startsWith(`${key} of [Service]: `));
      assert.match(error.message, /after a reload of the manager/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }),
);

void test('a space in the device of a limit is a RangeError with the key and without the value', () => {
  const call = () =>
    assignments('Service', {
      IOReadBandwidthMax: [{ device: '/dev/secret 1M', value: 100 }],
    });

  assert.throws(call, (error) => {
    assert.ok(error instanceof RangeError);
    assert.ok(error.message.startsWith('IOReadBandwidthMax of [Service]: '));
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
});
