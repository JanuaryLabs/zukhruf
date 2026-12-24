import { z } from 'zod';

import { type Commit, type Outcome, Step } from '@zukhruf/git-hooks';

const project = 'tools/peer-dependencies';

const PROJECT_JSON = z.object({
  targets: z.object({ check: z.object({ inputs: z.array(z.unknown()) }) }),
});

// The files that the check reads are the inputs of its nx target, so the
// step reads them from the staged project.json and the two lists cannot
// drift. `default` is each file of the project, as nx reads it.
function inputGlobs({ targets }: z.infer<typeof PROJECT_JSON>): string[] {
  return targets.check.inputs.map((input) => {
    if (input === 'default') return `${project}/**`;
    if (typeof input === 'string' && input.startsWith('{workspaceRoot}/'))
      return input.slice('{workspaceRoot}/'.length);
    throw new Error(
      `${project}/project.json: the pre-commit step reads only default and {workspaceRoot}/ inputs of the check target, not ${JSON.stringify(input)}`,
    );
  });
}

// The release does not wait for CI (root ADR 0007), so the peer checks of
// check.ts run before the commit too. When a commit changes a file that the
// check reads, a deletion included, the step runs check.ts in the snapshot of
// the staged commit, so it checks the staged manifests with the staged
// version sources of @zukhruf/nx.
export class PeerDependencies extends Step<Commit> {
  readonly name = 'peer-dependencies';

  async run(commit: Commit): Promise<Outcome> {
    const tree = await commit.tree();
    const projectJson = await tree.read(`${project}/project.json`);
    if (projectJson === undefined)
      return this.fail(`the staged commit has no ${project}/project.json`);
    const projectConfig = PROJECT_JSON.parse(JSON.parse(projectJson));
    if (!(await commit.touches(inputGlobs(projectConfig))))
      return this.skip('no staged file that the peer check reads');
    const snapshot = await commit.snapshot({ packages: true });
    const { status, stdout, stderr } = await snapshot.run(process.execPath, [
      '--no-warnings',
      `${project}/src/check.ts`,
    ]);
    if (status === 0)
      return this.pass(
        'nx migrate and init keep each peer of a published package in its range',
      );
    const output = `${stdout}${stderr}`.trimEnd();
    return this.fail(
      `node ${project}/src/check.ts exited with ${String(status)}:\n${output}`,
    );
  }
}
