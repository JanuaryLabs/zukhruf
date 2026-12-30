import { chmod, readFile, readdir } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';

/** A Docker CLI in front of the real one that writes down each `docker compose build`. With `refuseKept`, it fails each one that names a kept image. */
export async function recordingCli({ refuseKept = false } = {}) {
  const folder = await new TemporaryFiles().directory('compose-stack-cli-', {
    files: {
      'builds/.keep': '',
      docker: `#!/bin/sh
PATH=\${PATH#*:}
case " $* " in
  *' build '*)
    model=$(mktemp "\${0%/*}/builds/XXXXXX")
    cat > "$model"
    if ${String(refuseKept)} && grep -q compose-stack-kept: "$model"; then echo 'no kept image' >&2; exit 1; fi
    exec docker "$@" < "$model" ;;
  *) exec docker "$@" ;;
esac
`,
    },
  });
  await chmod(join(folder.path, 'docker'), 0o755);
  const builds = join(folder.path, 'builds');
  return {
    environment: { PATH: [folder.path, process.env['PATH']].join(delimiter) },
    /** What each build made: the kept images, or the stack's own. */
    async builds() {
      const names = (await readdir(builds)).filter((name) => name !== '.keep');
      const models = await Promise.all(
        names.map((name) => readFile(join(builds, name), 'utf8')),
      );
      return models
        .map((model) =>
          model.includes('compose-stack-kept:') ? 'kept' : 'own',
        )
        .toSorted();
    },
    [Symbol.asyncDispose]: () => folder[Symbol.asyncDispose](),
  };
}
