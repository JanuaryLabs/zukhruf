import { type Tree, updateJson } from '@nx/devkit';

import { apacheLicense } from './apache-license.ts';
import type { RootPackageJson } from './root-package-json.ts';

/** The SPDX ids that init writes a LICENSE for (ADR 0029). */
export type License = 'MIT' | 'Apache-2.0';

/** The license of a repo and who holds its copyright. */
export interface LicenseOptions {
  license: License;
  copyrightHolder: string;
}

function mitLicense(year: number, holder: string): string {
  return `MIT License

Copyright (c) ${year} ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
}

const licenseTexts: Record<License, (year: number, holder: string) => string> =
  { MIT: mitLicense, 'Apache-2.0': apacheLicense };

/**
 * Sets the root package.json `license` and writes the root LICENSE with the
 * UTC year of `clock` and the holder. A LICENSE that is there stays as it is.
 */
export function writeLicense(
  tree: Tree,
  { license, copyrightHolder }: LicenseOptions,
  clock: { Date: { now(): number } },
): void {
  updateJson(tree, 'package.json', (packageJson: RootPackageJson) => ({
    ...packageJson,
    license,
  }));
  if (tree.exists('LICENSE')) return;
  tree.write(
    'LICENSE',
    licenseTexts[license](
      new Date(clock.Date.now()).getUTCFullYear(),
      copyrightHolder,
    ),
  );
}
