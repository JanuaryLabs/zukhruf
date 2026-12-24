import type { Rule } from 'eslint';

import { isTestFile, matchesAnyGlob } from '../authoring/path-scope.ts';
import { nearestPackage } from '../workspace/package-manifest.ts';
import { projectOf } from '../workspace/project-manifest.ts';
import { relativeToWorkspace } from '../workspace/workspace-root.ts';

/** The packages of an app with a web client, whose component tests import the component. */
const WEB_CLIENT = new Set([
  'react-dom',
  'react-native',
  'expo',
  'next',
  'electron',
  'vite',
]);

export const inTestingFolder = (path: string): boolean =>
  matchesAnyGlob(path, ['**/testing/**']);

function isInApp(filename: string): boolean {
  const project = projectOf(filename);
  return (
    project !== undefined &&
    relativeToWorkspace(project.root).startsWith('apps/')
  );
}

const hasWebClient = (filename: string): boolean =>
  nearestPackage(filename)?.dependencies.some(
    (name) => WEB_CLIENT.has(name) || name.startsWith('@vitejs/'),
  ) ?? false;

/** Whether the linted file is a test of a server app, outside its harness (docs/adr/0033). */
export const isServerTest = ({ physicalFilename }: Rule.RuleContext): boolean =>
  isTestFile(physicalFilename) &&
  !inTestingFolder(physicalFilename) &&
  isInApp(physicalFilename) &&
  !hasWebClient(physicalFilename);
