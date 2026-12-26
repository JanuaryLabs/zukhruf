import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { parsePin } from './pin.ts';

void test.each(
  [
    { spec: '0.1.86', operator: '', version: '0.1.86' },
    { spec: '^0.1.86', operator: '^', version: '0.1.86' },
    { spec: '~0.1.86', operator: '~', version: '0.1.86' },
    { spec: 'v0.1.86', operator: '', version: '0.1.86' },
    { spec: '^v0.1.86', operator: '^', version: '0.1.86' },
    { spec: '^ 0.1.86', operator: '^', version: '0.1.86' },
    { spec: '^0.1.86 ', operator: '^', version: '0.1.86' },
    { spec: ' 0.1.86', operator: '', version: '0.1.86' },
    { spec: ' ^0.1.86', operator: '^', version: '0.1.86' },
    { spec: '0.1.86+b1', operator: '', version: '0.1.86' },
    { spec: '^0.1.86+b1', operator: '^', version: '0.1.86' },
    { spec: '0.1.86-rc.1', operator: '', version: '0.1.86-rc.1' },
    { spec: '0.1.86-rc-1', operator: '', version: '0.1.86-rc-1' },
    { spec: '^0.0.0-pr-12-ab3', operator: '^', version: '0.0.0-pr-12-ab3' },
  ],
  ({ spec, operator, version }) =>
    test(`'${spec}' pins ${version} with the operator '${operator}'`, () => {
      const pin = parsePin(spec);

      assert.deepEqual(pin, { operator, version });
    }),
);

void test.each(
  [
    { spec: '01.2.3', form: 'a leading zero in the version' },
    { spec: '1.2.3-01', form: 'a leading zero in the prerelease' },
    { spec: '1.2.3-a_b', form: 'an underscore in the prerelease' },
    { spec: '9007199254740992.0.0', form: 'a number above the safe integers' },
    { spec: '=0.1.86', form: 'an equals sign' },
    { spec: '>=0.1.86', form: 'a lower bound' },
    { spec: '0.1.x', form: 'an x-range' },
    { spec: '^0.1', form: 'a version of two parts' },
    { spec: '*', form: 'any version' },
    { spec: '', form: 'an empty string' },
    { spec: '>=0.1 <1', form: 'two bounds' },
    { spec: '^0.1.0 || ^0.2.0', form: 'a choice of ranges' },
    { spec: 'workspace:*', form: 'any version of the workspace' },
    { spec: 'workspace:^0.1.86', form: 'a caret range of the workspace' },
    { spec: 'npm:x@^0.1.86', form: 'an alias' },
    { spec: 'latest', form: 'a tag' },
    { spec: 'file:../x', form: 'a folder' },
    { spec: 'git+https://h/x.git#v0.1.86', form: 'a git repository' },
    { spec: 'catalog:', form: 'a catalog' },
  ],
  ({ spec, form }) =>
    test(`'${spec}', ${form}, is no pin`, () => {
      const pin = parsePin(spec);

      assert.equal(pin, undefined);
    }),
);
