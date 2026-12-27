import type { Tree } from '@nx/devkit';

import type { RootDependencies } from '../../root-dependencies.ts';
import type { App } from '../node-app.ts';

/** What the Dockerfile of an app is written from. */
export interface Image extends Pick<
  App,
  'projectRoot' | 'projectName' | 'port'
> {
  /** The `name` of the app's package.json, which npm finds the app by. Nx can give the project another one. */
  packageName: string;
  /** The `workspaces` of the root package.json: npm ci reads the manifest of each. */
  workspaces: string[];
  /** The paired web app, whose build the image serves. A backend with no pair has none. */
  spa: { projectName: string; projectRoot: string } | undefined;
}

/** The stage of the Dockerfile in which `node --watch` runs the source on a laptop. */
export interface WatchStage {
  name: 'runtime' | 'watch';
  /** Its WORKDIR, where the workspace root is. */
  folder: string;
  /** What the server needs of the `ENV` of `runtime`, when the stage does not set it. */
  environment?: Record<string, string>;
}

/** How the image gets the server's code. */
export interface ServerBuild {
  /** The executor of the app's `build` target. It says which server build an app has. */
  executor: string;
  /** The `bundler` that @nx/node gets. */
  nxBundler: 'esbuild' | 'tsc';
  /** What the build adds to the root package.json. */
  root: Partial<Pick<RootDependencies, 'devDependencies' | 'allowScripts'>>;
  /** Writes the `build` target, and its default in nx.json when it needs one. */
  configure(tree: Tree, projectRoot: string): void;
  /** What the app's manifest declares for a workspace package that it imports. */
  dependenciesOn(library: {
    name: string;
    dependencies: Record<string, string>;
  }): Record<string, string>;
  /** The Dockerfile of the app. node-app and the dokploy generator read the projects that it builds, the app first, from its `--projects` list. */
  dockerfile(image: Image): string;
  watchStage: WatchStage;
}
