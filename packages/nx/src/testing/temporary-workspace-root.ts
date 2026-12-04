import { TemporaryFiles } from '@zukhruf/fs';

// Nx reads its workspace root once, when its first module loads, from
// NX_WORKSPACE_ROOT_PATH or else from the folder of the working directory
// (nx/dist/src/utils/workspace-root.js). The tests run in packages/nx, so
// without this module the Nx code under a virtual Tree (the project graph of
// @nx/eslint and @nx/react, the tsconfig.json of @nx/vite, the nx.json of
// @nx/devkit) reads the real repository. A test file imports this module
// before anything that loads Nx; ES modules evaluate in import order (#7185).
const workspace = new TemporaryFiles().directorySync('nx-workspace-root-', {
  files: {
    'nx.json': '{}\n',
    'package.json': '{ "name": "workspace", "private": true }\n',
  },
});
process.env['NX_WORKSPACE_ROOT_PATH'] = workspace.path;
process.on('exit', workspace.cleanup);
