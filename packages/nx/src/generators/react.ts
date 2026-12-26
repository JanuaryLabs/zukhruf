import { nxVersion, appPackageVersions as versions } from './versions.ts';

/**
 * The root packages of a React project, for react-app and ui-package. Vite 8
 * is the peer of @rolldown/plugin-babel and @vitejs/plugin-react.
 */
export const reactRootPackages: Record<string, string> = {
  '@rolldown/plugin-babel': versions['@rolldown/plugin-babel'],
  '@tailwindcss/vite': versions['@tailwindcss/vite'],
  '@types/react': versions['@types/react'],
  '@types/react-dom': versions['@types/react-dom'],
  '@vitejs/plugin-react': versions['@vitejs/plugin-react'],
  'babel-plugin-react-compiler': versions['babel-plugin-react-compiler'],
  tailwindcss: versions.tailwindcss,
  vite: versions.vite,
};

/** Packages that @nx/react and @nx/js add to the root and no project loads from there. */
export const reactResidue = ['react', 'react-dom', '@swc/helpers'];

/**
 * @juristr/nx-tailwind-sync depends on @nx/devkit 21.1.2, whose peer would
 * install a second `nx`. The edge goes to the one Nx version (#4532).
 */
export const tailwindSyncOverrides = {
  '@juristr/nx-tailwind-sync': { '@nx/devkit': nxVersion },
};

/**
 * The ESLint config of a React project: `@zukhruf/eslint/react`, the root
 * config, the `zukhruf/<name>` configs of `extra` and `@zukhruf/eslint/tailwind`,
 * which reads Tailwind's own theme.
 */
export function reactEslintConfig(
  rootOffset: string,
  extra: readonly string[],
): string {
  const zukhrufImport =
    extra.length > 0 ? "import zukhruf from '@zukhruf/eslint';\n" : '';
  const configs = extra
    .map((name) => `  ...zukhruf.configs['${name}'],\n`)
    .join('');
  return `${zukhrufImport}import react from '@zukhruf/eslint/react';
import tailwind from '@zukhruf/eslint/tailwind';

import baseConfig from '${rootOffset}eslint.config.mjs';

export default [
  ...react,
  ...baseConfig,
${configs}  ...tailwind,
];
`;
}
