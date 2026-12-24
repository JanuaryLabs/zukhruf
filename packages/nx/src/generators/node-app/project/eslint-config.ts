export function eslintConfig(rootOffset: string): string {
  return `import zukhruf from '@zukhruf/eslint';

import baseConfig, { modernNodeRecommended } from '${rootOffset}eslint.config.mjs';

export default [
  ...baseConfig,
  ...zukhruf.configs['hono'],
  ...modernNodeRecommended,
  { settings: { env: { startupFile: 'src/env.ts' } } },
];
`;
}
