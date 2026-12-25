import { pathToFileURL } from 'node:url';

/**
 * The plugin at `entry`, a built or a source file `<area>/plugin` of this
 * package, with the paths of Windows: `files` go into the workspace and
 * `plugin` into its `nx.json`. In the nx process, each module of this package
 * gets `windows-path.ts` for `node:path`; nx and @nx/devkit keep the paths of
 * this machine.
 */
export const windowsPlugin = (entry: string) => ({
  plugin: './windows-plugin.cjs',
  files: {
    'windows-plugin.cjs': `const { registerHooks } = require('node:module');
registerHooks({
  resolve: (specifier, context, next) =>
    next(
      specifier === 'node:path' &&
        context.parentURL?.startsWith(${JSON.stringify(new URL('..', pathToFileURL(entry)).href)})
        ? ${JSON.stringify(new URL('./windows-path.ts', import.meta.url).href)}
        : specifier,
      context,
    ),
});
module.exports = require(${JSON.stringify(entry)});
`,
  },
});
