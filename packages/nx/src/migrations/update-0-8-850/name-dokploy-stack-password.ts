import { type Tree, getProjects, joinPathFragments } from '@nx/devkit';

const name = 'name-dokploy-stack-password';

const moduleCall = /^module "[^"]+" \{\n[\s\S]*?^\}/gm;

/**
 * #11645, ADR 0043 decision 13: the dokploy-stack module, which each host calls
 * at main, has the input postgres_password in place of database, and writes no
 * CONNECTION_STRING.
 */
export default function nameDokployStackPassword(tree: Tree): {
  nextSteps: string[];
} {
  const nextSteps = [...getProjects(tree).values()].flatMap(({ root }) => {
    const environments = joinPathFragments(root, 'src/environments');
    const files = tree
      .children(environments)
      .map((environment) =>
        joinPathFragments(environments, environment, 'main.tf'),
      )
      .filter((file) => passesDatabase(tree, file));
    return files.length === 0
      ? []
      : [
          `${name}: ${files.join(' and ')}: the dokploy-stack module has no input database and writes no CONNECTION_STRING. Make three edits before the next deploy. (1) In main.tf, replace the argument database by postgres_password = true; the password in the state stays. (2) In the file that compose_file names, each service with \${CONNECTION_STRING} gets the URL itself: CONNECTION_STRING: postgresql://<user>:\${POSTGRES_PASSWORD}@<service>:5432/<database>. (3) Each service that has env_file: .env and reads CONNECTION_STRING gets the same line under environment. No plan reports a missing (3): the plan passes, and the deploy starts that service with no CONNECTION_STRING. Check it with docker compose config, which must show CONNECTION_STRING in each of them.`,
        ];
  });
  return { nextSteps };
}

function passesDatabase(tree: Tree, file: string): boolean {
  const text = tree.read(file, 'utf-8');
  if (text === null) return false;
  return text
    .matchAll(moduleCall)
    .some(
      ([call]) =>
        call.includes('//packages/nx/opentofu/dokploy-stack') &&
        /^\s*database\s*=\s*\{/m.test(call),
    );
}
