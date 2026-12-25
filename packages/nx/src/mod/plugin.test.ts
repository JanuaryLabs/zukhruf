import assert from 'node:assert/strict';
import { chmod, rm } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { windowsPlugin } from '../testing/windows-plugin.ts';
import {
  projectJson,
  workspace as temporaryWorkspace,
} from '../testing/workspace.ts';

const modEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/mod'));
const testEntry = fileURLToPath(import.meta.resolve('@zukhruf/nx/test'));

interface Target {
  executor?: string;
  options: { command: string; cwd?: string };
  cache?: boolean;
  inputs?: unknown[];
  outputs?: string[];
  dependsOn?: string[];
}

// A `claude` 2.1.351 on the PATH of the tasks that logs each call, each
// argument in brackets with the guard variables, to `claude.log` in the
// workspace root. `--plugin-dir` writes what Claude Code writes for a mod being
// developed: the types, whose first line names the version `writes`, and a
// tsconfig.json in the plugin root that extends the generated one, unless the
// plugin has one. `writes: false` writes nothing, as Claude Code with no
// CLAUDE_CODE_PLUGIN_DIR_WATCH.
const fakeClaude = (
  root: string,
  { writes }: { writes: string | false },
) => `#!/bin/sh
{ printf 'claude'; for argument in "$@"; do printf ' [%s]' "$argument"; done; printf ' watch=%s url=%s key=%s bedrock=%s vertex=%s foundry=%s\\n' "$CLAUDE_CODE_PLUGIN_DIR_WATCH" "$ANTHROPIC_BASE_URL" "$ANTHROPIC_API_KEY" "\${CLAUDE_CODE_USE_BEDROCK-unset}" "\${CLAUDE_CODE_USE_VERTEX-unset}" "\${CLAUDE_CODE_USE_FOUNDRY-unset}"; } >> "${root}/claude.log"
if [ "$1" = --version ]; then echo '2.1.351 (Claude Code)'; exit 0; fi
if [ "$1" = --plugin-dir ] && [ ${writes === false ? 0 : 1} = 1 ]; then
  mkdir -p "$2/.claude-plugin/types/claude-code"
  echo '// Written by Claude Code ${String(writes)}.' > "$2/.claude-plugin/types/claude-code/index.d.ts"
  echo 'interface Hook { readonly event: string }' >> "$2/.claude-plugin/types/claude-code/index.d.ts"
  echo '{ "compilerOptions": { "strict": true, "noEmit": true, "types": [] }, "include": ["claude-code", "../../hooks"] }' > "$2/.claude-plugin/types/tsconfig.json"
  [ -f "$2/tsconfig.json" ] || echo '{ "extends": "./.claude-plugin/types/tsconfig.json" }' > "$2/tsconfig.json"
fi
`;

async function workspace(
  signal: AbortSignal,
  files: Record<string, string>,
  {
    plugins = [modEntry],
    claude = { writes: '2.1.351' },
  }: {
    plugins?: string[];
    claude?: { writes: string | false } | 'absent';
  } = {},
) {
  const probe = await temporaryWorkspace<Target>({
    files,
    plugins,
    // zukhruf's `tsc`: TypeScript 7.
    links: ['nx', '@typescript/native'],
    packages: {},
    signal,
  });
  if (claude !== 'absent') {
    await probe.write(
      'node_modules/.bin/claude',
      fakeClaude(probe.path, claude),
    );
    await chmod(join(probe.path, 'node_modules/.bin/claude'), 0o755);
  }
  return probe;
}

const modHooks = '{ "modules": ["./register.ts"] }\n';
const register = 'export default function register(): void {}\n';

// The layout of agent-plugin: the plugin root holds the manifest, whose
// `hooks` field names the hooks file of the mod folder, and the project is the
// mod folder inside it. The files that Claude Code writes are git-ignored.
const modFolder = {
  '.gitignore': '.claude-plugin/types/\napps/coding/tsconfig.json\n',
  'apps/coding/.claude-plugin/plugin.json':
    '{ "name": "coding", "hooks": "./mods/hooks/hooks.json" }\n',
  'apps/coding/hooks/hooks.json': '{ "hooks": {} }\n',
  'apps/coding/mods/project.json': projectJson('coding-mods'),
  'apps/coding/mods/hooks/hooks.json': modHooks,
  'apps/coding/mods/hooks/register.ts': register,
};

// The layout of agent-backlog's backlog-tickets: the project is the plugin
// root, and the hooks file is the plugin's `hooks/hooks.json`.
const modPlugin = {
  'backlog-tickets/project.json': projectJson('backlog-tickets'),
  'backlog-tickets/.claude-plugin/plugin.json':
    '{ "name": "backlog-tickets" }\n',
  'backlog-tickets/hooks/hooks.json': modHooks,
  'backlog-tickets/hooks/register.ts': register,
};

test('a mod folder inside its plugin gets generate, typecheck and test, and generate writes the types of the plugin root', async (t) => {
  await using probe = await workspace(t.signal, modFolder);

  const targets = await probe.targets('coding-mods');

  assert.partialDeepStrictEqual(targets, {
    generate: {
      executor: 'nx:run-commands',
      options: { cwd: 'apps/coding/mods' },
      cache: true,
      inputs: [
        '{workspaceRoot}/apps/coding/.claude-plugin/plugin.json',
        '{workspaceRoot}/apps/coding/mods/hooks/hooks.json',
        { runtime: 'claude --version' },
      ],
      outputs: [
        '{workspaceRoot}/apps/coding/.claude-plugin/types',
        '{workspaceRoot}/apps/coding/tsconfig.json',
      ],
    },
    typecheck: {
      executor: 'nx:run-commands',
      options: { command: 'tsc -p tsconfig.json', cwd: 'apps/coding/mods' },
      cache: true,
      inputs: ['default', { dependentTasksOutputFiles: '**/*' }],
    },
    test: {
      executor: 'nx:run-commands',
      options: { command: 'claude plugin test apps/coding/mods' },
      cache: true,
      inputs: [
        '{projectRoot}/**/*',
        '{workspaceRoot}/apps/coding/.claude-plugin/plugin.json',
        { runtime: 'claude --version' },
      ],
    },
  });
  // The script of this package, from the project root, given the plugin
  // root from the project root.
  assert.match(
    targets['generate']?.options.command ?? '',
    /^node "\.\.\/.*\/mod\/scripts\/generate\.[jt]s" "\.\."$/,
  );
  assert.equal(targets['generate']?.dependsOn, undefined);
});

test('a plugin root that is its own project gets the mod targets with its own folder as the plugin', async (t) => {
  await using probe = await workspace(t.signal, modPlugin);

  const targets = await probe.targets('backlog-tickets');

  assert.partialDeepStrictEqual(targets, {
    generate: {
      options: { cwd: 'backlog-tickets' },
      inputs: [
        '{workspaceRoot}/backlog-tickets/.claude-plugin/plugin.json',
        '{workspaceRoot}/backlog-tickets/hooks/hooks.json',
        { runtime: 'claude --version' },
      ],
      outputs: [
        '{workspaceRoot}/backlog-tickets/.claude-plugin/types',
        '{workspaceRoot}/backlog-tickets/tsconfig.json',
      ],
    },
    test: { options: { command: 'claude plugin test backlog-tickets' } },
  });
  assert.match(targets['generate']?.options.command ?? '', / "\."$/);
});

test('a plugin with its own tsconfig.json keeps it: generate does not output it, so a cache replay leaves an edit of it', async (t) => {
  const own = '{ "extends": "./.claude-plugin/types/tsconfig.json" }\n';
  const edited =
    '{ "extends": "./.claude-plugin/types/tsconfig.json", "include": ["hooks", "tests"] }\n';
  await using probe = await workspace(t.signal, {
    ...modPlugin,
    'backlog-tickets/tsconfig.json': own,
  });

  const targets = await probe.targets('backlog-tickets');
  const first = await probe.nx('run', 'backlog-tickets:generate');
  await probe.write('backlog-tickets/tsconfig.json', edited);
  await rm(join(probe.path, 'backlog-tickets/.claude-plugin/types'), {
    recursive: true,
  });
  const replayed = await probe.nx('run', 'backlog-tickets:generate');

  assert.deepEqual(targets['generate']?.outputs, [
    '{workspaceRoot}/backlog-tickets/.claude-plugin/types',
  ]);
  assert.equal(first.exitCode, 0, first.output);
  assert.equal(replayed.exitCode, 0, replayed.output);
  assert.match(replayed.output, /Cache: +1\/1 hit/);
  assert.match(
    await probe.read(
      'backlog-tickets/.claude-plugin/types/claude-code/index.d.ts',
    ),
    /^\/\/ Written by Claude Code 2\.1\.351\.\n/,
  );
  assert.equal(await probe.read('backlog-tickets/tsconfig.json'), edited);
});

test('with the paths of Node on Windows, which hold backslashes, a mod under a folder is found and its generate target holds forward slashes', async (t) => {
  const windows = windowsPlugin(modEntry);
  await using probe = await workspace(
    t.signal,
    {
      'apps/coding/.claude-plugin/plugin.json':
        '{ "name": "coding", "hooks": "./mods/first/hooks.json" }\n',
      'apps/coding/mods/first/project.json': projectJson('first'),
      'apps/coding/mods/first/hooks.json': modHooks,
      'apps/own/.claude-plugin/plugin.json': '{ "name": "own" }\n',
      'apps/own/project.json': projectJson('own'),
      'apps/own/hooks/hooks.json': modHooks,
      'apps/own/tsconfig.json': '{}\n',
      ...windows.files,
    },
    { plugins: [windows.plugin] },
  );

  const [first, own] = await Promise.all(['first', 'own'].map(probe.targets));

  // The path from the project to the script of this package has no drive: both
  // are on the drive of the workspace.
  const script = relative(
    join(probe.path, 'apps/coding/mods/first'),
    join(dirname(modEntry), 'scripts', `generate${extname(modEntry)}`),
  );
  assert.partialDeepStrictEqual(first?.['generate'], {
    options: { command: `node "${script}" "../.."` },
    inputs: [
      '{workspaceRoot}/apps/coding/.claude-plugin/plugin.json',
      '{workspaceRoot}/apps/coding/mods/first/hooks.json',
      { runtime: 'claude --version' },
    ],
    outputs: [
      '{workspaceRoot}/apps/coding/.claude-plugin/types',
      '{workspaceRoot}/apps/coding/tsconfig.json',
    ],
  });
  assert.deepEqual(own?.['generate']?.outputs, [
    '{workspaceRoot}/apps/own/.claude-plugin/types',
  ]);
});

test('with the paths of Node on Windows, the test area finds a mod under a folder and gives it no node --test', async (t) => {
  const windows = windowsPlugin(testEntry);
  await using probe = await workspace(
    t.signal,
    {
      ...modFolder,
      'apps/coding/mods/resume.test.ts':
        "import { test } from 'claude-code/testing';\n",
      'packages/plain/project.json': projectJson('plain'),
      'packages/plain/plain.test.ts': "import { test } from 'node:test';\n",
      ...windows.files,
    },
    { plugins: [windows.plugin] },
  );

  const [mod, plain] = await Promise.all(
    ['coding-mods', 'plain'].map(probe.targets),
  );

  assert.equal(mod?.['test'], undefined);
  assert.match(plain?.['test']?.options.command ?? '', /--test /);
});

test('a hooks file of any name that the manifest names makes a mod, in the string and the array form of hooks', async (t) => {
  await using probe = await workspace(t.signal, {
    'apps/named/.claude-plugin/plugin.json':
      '{ "name": "named", "hooks": "./mods/mod-hooks.json" }\n',
    'apps/named/mods/project.json': projectJson('named-mods'),
    'apps/named/mods/mod-hooks.json': modHooks,
    'apps/listed/.claude-plugin/plugin.json':
      '{ "name": "listed", "hooks": ["./hooks/commands.json", "./mods/hooks/hooks.json"] }\n',
    'apps/listed/hooks/commands.json': '{ "hooks": {} }\n',
    'apps/listed/mods/project.json': projectJson('listed-mods'),
    'apps/listed/mods/hooks/hooks.json': modHooks,
  });

  const listed = await probe.nx('show', 'projects', '--withTarget', 'generate');
  const named = await probe.targets('named-mods');

  assert.equal(listed.exitCode, 0, listed.output);
  assert.deepEqual(listed.stdout.trim().split('\n').toSorted(), [
    'listed-mods',
    'named-mods',
  ]);
  assert.deepEqual(named['generate']?.inputs, [
    '{workspaceRoot}/apps/named/.claude-plugin/plugin.json',
    '{workspaceRoot}/apps/named/mods/mod-hooks.json',
    { runtime: 'claude --version' },
  ]);
});

test('only a project that owns a hooks file with modules that its plugin loads gets the mod targets, and no mod makes a project', async (t) => {
  await using probe = await workspace(t.signal, {
    ...modPlugin,
    // Command hooks only: no `modules` key.
    'packages/hooks-only/project.json': projectJson('hooks-only'),
    'packages/hooks-only/.claude-plugin/plugin.json':
      '{ "name": "hooks-only" }\n',
    'packages/hooks-only/hooks/hooks.json': '{ "hooks": {} }\n',
    // A hooks file with modules that no manifest loads.
    'packages/unloaded/project.json': projectJson('unloaded'),
    'packages/unloaded/.claude-plugin/plugin.json': '{ "name": "unloaded" }\n',
    'packages/unloaded/mods/hooks.json': modHooks,
    // A mod with no project root of its own or inside it.
    'plugins/loose/.claude-plugin/plugin.json': '{ "name": "loose" }\n',
    'plugins/loose/hooks/hooks.json': modHooks,
    // A hooks file that is not JSON.
    'packages/broken/project.json': projectJson('broken'),
    'packages/broken/.claude-plugin/plugin.json': '{ "name": "broken" }\n',
    'packages/broken/hooks/hooks.json': '{ "modules": [',
  });

  const listed = await probe.nx('show', 'projects', '--withTarget', 'generate');
  const all = await probe.nx('show', 'projects');

  assert.equal(listed.exitCode, 0, listed.output);
  assert.equal(listed.stdout.trim(), 'backlog-tickets');
  assert.equal(all.exitCode, 0, all.output);
  assert.deepEqual(all.stdout.trim().split('\n').toSorted(), [
    'backlog-tickets',
    'broken',
    'hooks-only',
    'unloaded',
  ]);
});

test('a plugin with two mods hooks files stops the graph of the mod area with an error that names the plugin and both files, and the test area only skips it', async (t) => {
  const files = {
    'apps/twice/project.json': projectJson('twice'),
    'apps/twice/.claude-plugin/plugin.json':
      '{ "name": "twice", "hooks": "./mods/hooks.json" }\n',
    'apps/twice/hooks/hooks.json': modHooks,
    'apps/twice/mods/hooks.json': modHooks,
    'apps/twice/twice.test.ts': "import { test } from 'claude-code/testing';\n",
  };
  await using modArea = await workspace(t.signal, files);
  await using testArea = await workspace(t.signal, files, {
    plugins: [testEntry],
  });

  const shown = await modArea.nx('show', 'projects');
  const skipped = await testArea.targets('twice');

  assert.notEqual(shown.exitCode, 0);
  assert.match(
    shown.output,
    /a plugin has one mods hooks file, and the plugin apps\/twice has 2: /,
  );
  assert.match(shown.output, /apps\/twice\/hooks\/hooks\.json/);
  assert.match(shown.output, /apps\/twice\/mods\/hooks\.json/);
  assert.equal(skipped['test'], undefined);
});

test('generate loads the plugin with /reload-plugins under the no-spend guard, and replays the types and the git-ignored plugin tsconfig.json from the cache', async (t) => {
  await using probe = await workspace(t.signal, {
    ...modFolder,
    // Nx gives each task the variables of the workspace's .env.
    '.env':
      'CLAUDE_CODE_USE_BEDROCK=1\nCLAUDE_CODE_USE_VERTEX=1\nCLAUDE_CODE_USE_FOUNDRY=1\n',
  });

  const first = await probe.nx('run', 'coding-mods:generate');
  await rm(join(probe.path, 'apps/coding/.claude-plugin/types'), {
    recursive: true,
  });
  await rm(join(probe.path, 'apps/coding/tsconfig.json'));
  const replayed = await probe.nx('run', 'coding-mods:generate');
  const restored = await probe.read(
    'apps/coding/.claude-plugin/types/claude-code/index.d.ts',
  );
  const tested = await probe.nx('run', 'coding-mods:test');

  assert.equal(first.exitCode, 0, first.output);
  assert.equal(replayed.exitCode, 0, replayed.output);
  assert.match(replayed.output, /Cache: +1\/1 hit/);
  assert.match(restored, /^\/\/ Written by Claude Code 2\.1\.351\.\n/);
  assert.equal(
    await probe.read('apps/coding/tsconfig.json'),
    '{ "extends": "./.claude-plugin/types/tsconfig.json" }\n',
  );
  assert.equal(tested.exitCode, 0, tested.output);
  const guard =
    'watch=1 url=http://127.0.0.1:9 key=invalid bedrock=unset vertex=unset foundry=unset';
  assert.equal(
    await probe.read('claude.log'),
    [
      `claude [--version] ${guard}`,
      `claude [--plugin-dir] [..] [-p] [/reload-plugins] [--tools] [] [--strict-mcp-config] [--setting-sources] [] [--no-session-persistence] ${guard}`,
      // The test target runs claude with the task's variables.
      'claude [plugin] [test] [apps/coding/mods] watch= url= key= bedrock=1 vertex=1 foundry=1',
      '',
    ].join('\n'),
  );
});

test('generate fails when the types name another Claude Code version than claude --version', async (t) => {
  await using probe = await workspace(t.signal, modPlugin, {
    claude: { writes: '2.1.300' },
  });

  const run = await probe.nx('run', 'backlog-tickets:generate');

  assert.notEqual(run.exitCode, 0);
  assert.match(
    run.output,
    /\S+\/backlog-tickets\/\.claude-plugin\/types\/claude-code\/index\.d\.ts starts with "\/\/ Written by Claude Code 2\.1\.300\.", not "\/\/ Written by Claude Code 2\.1\.351\.": a different Claude Code wrote it/,
  );
});

test('an edit of the plugin manifest above the project runs the test target again instead of replaying it', async (t) => {
  await using probe = await workspace(t.signal, modFolder);

  const first = await probe.nx('run', 'coding-mods:test');
  const replayed = await probe.nx('run', 'coding-mods:test');
  await probe.write(
    'apps/coding/.claude-plugin/plugin.json',
    '{ "name": "coding", "hooks": "./mods/hooks/hooks.json", "userConfig": { "mode": { "type": "string", "default": "fast" } } }\n',
  );
  const edited = await probe.nx('run', 'coding-mods:test');

  assert.equal(first.exitCode, 0, first.output);
  assert.match(replayed.output, /Cache: +1\/1 hit/);
  assert.equal(edited.exitCode, 0, edited.output);
  assert.doesNotMatch(edited.output, /Cache: +1\/1 hit/);
  assert.equal(
    (await probe.read('claude.log')).match(/^claude \[plugin\] \[test\] /gm)
      ?.length,
    2,
  );
});

test('generate removes the old types first and fails when Claude Code writes none', async (t) => {
  await using probe = await workspace(t.signal, modPlugin, {
    claude: { writes: false },
  });
  await probe.write(
    'backlog-tickets/.claude-plugin/types/claude-code/index.d.ts',
    '// Written by Claude Code 2.1.351.\n',
  );

  const run = await probe.nx('run', 'backlog-tickets:generate');

  assert.notEqual(run.exitCode, 0);
  assert.match(
    run.output,
    /Claude Code 2\.1\.351 loaded the plugin \S+\/backlog-tickets and wrote no \S+\/backlog-tickets\/\.claude-plugin\/types\/claude-code\/index\.d\.ts/,
  );
});

test('generate with no claude on the PATH fails and says that it needs the claude CLI', async (t) => {
  await using probe = await workspace(t.signal, modPlugin, {
    claude: 'absent',
  });

  const run = await probe.nx('run', 'backlog-tickets:generate');

  assert.notEqual(run.exitCode, 0);
  assert.match(
    run.output,
    /The generate target of the mod \S+\/backlog-tickets needs the claude CLI on the PATH/,
  );
});

test('typecheck after generate runs tsc on the hooks with the generated types, and test runs claude plugin test on the project', async (t) => {
  await using probe = await workspace(t.signal, {
    ...modPlugin,
    'backlog-tickets/hooks/register.ts':
      'export const hook: Hook = { event: 1 };\n',
    // The rule of ADR 0019 that init writes.
    'nx.json': `${JSON.stringify({
      useDaemonProcess: false,
      plugins: [modEntry],
      targetDefaults: {
        typecheck: { dependsOn: ['generate', '...'] },
        test: { dependsOn: ['generate', '...'] },
      },
    })}\n`,
  });

  const wrong = await probe.nx('run', 'backlog-tickets:typecheck');
  await probe.write(
    'backlog-tickets/hooks/register.ts',
    "export const hook: Hook = { event: 'Stop' };\n",
  );
  const right = await probe.nx('run', 'backlog-tickets:typecheck');
  const tested = await probe.nx('run', 'backlog-tickets:test');

  assert.notEqual(wrong.exitCode, 0);
  assert.match(wrong.output, /TS2322/);
  assert.equal(right.exitCode, 0, right.output);
  assert.equal(tested.exitCode, 0, tested.output);
  assert.match(
    await probe.read('claude.log'),
    /^claude \[plugin\] \[test\] \[backlog-tickets\] /m,
  );
});

test('the test area gives a mod no node --test, whichever of the two areas nx.json lists last', async (t) => {
  const files = {
    ...modFolder,
    'apps/coding/mods/resume.test.ts':
      "import { test } from 'claude-code/testing';\n",
    'packages/plain/project.json': projectJson('plain'),
    'packages/plain/plain.test.ts': "import { test } from 'node:test';\n",
  };
  await using modLast = await workspace(t.signal, files, {
    plugins: [testEntry, modEntry],
  });
  await using testLast = await workspace(t.signal, files, {
    plugins: [modEntry, testEntry],
  });
  await using testOnly = await workspace(t.signal, files, {
    plugins: [testEntry],
  });

  const [first, second, only, plain] = await Promise.all([
    modLast.targets('coding-mods'),
    testLast.targets('coding-mods'),
    testOnly.targets('coding-mods'),
    testOnly.targets('plain'),
  ]);

  assert.deepEqual(
    [first, second].map((targets) => targets['test']?.options.command),
    [
      'claude plugin test apps/coding/mods',
      'claude plugin test apps/coding/mods',
    ],
  );
  assert.equal(only['test'], undefined);
  assert.match(plain['test']?.options.command ?? '', /--test /);
});
