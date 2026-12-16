import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { repository } from './pre-commit-repository.ts';
import { toolPackages } from './tool-packages.ts';

// A repo with the pre-commit `hook`, the ESLint of this workspace and the
// repo's `eslintConfig`, for a step that lints staged files. A write makes
// the folders of its path.
export async function lintedRepository(
  root: string,
  hook: string,
  eslintConfig: string,
) {
  const repo = await repository(root, hook);
  await toolPackages(root, ['eslint']);
  await repo.write('.gitignore', 'node_modules\n');
  await repo.git('add', 'package-lock.json', '.gitignore');
  await repo.write('eslint.config.mjs', eslintConfig);
  return {
    ...repo,
    async write(path: string, content: string) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await repo.write(path, content);
    },
  };
}
