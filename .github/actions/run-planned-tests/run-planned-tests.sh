#!/usr/bin/env bash
set -euo pipefail

reports="$RUNNER_TEMP/test-reports"
mkdir -p "$reports/.nx"

# The runner starts one worker process for each job, so its age is the setup time.
setup="$(ps -C Runner.Worker -o etimes= | head -1 | tr -d ' ' || true)"
[ -z "$setup" ] || echo "{\"setup\": $setup}" > "$reports/machine.json"

projects="$(jq -er '.projects' <<< "$ENTRY")"
# test-plan splits the paths by spaces.
read -ra files <<< "$(jq -r '.files' <<< "$ENTRY")"

tree() { git status --porcelain --untracked-files=all; }
before="$(tree)"

failed=0
NX_PROFILE=.nx/nx-profile.json ZUKHRUF_TEST_CPU_REPORT=1 \
  npx nx run-many -t test --projects="$projects" ${files[0]:+-- "${files[@]}"} || failed=1

# A file that a test writes and git does not ignore changes the next cache key
# of its project, so no later run hits the cache.
after="$(tree)"
if [ "$before" != "$after" ]; then
  diff <(echo "$before") <(echo "$after") || true
  echo "::error::The tests wrote or changed the files above, which git does not ignore."
  failed=1
fi

cp .nx/nx-profile.json "$reports/.nx/" || true
find . -name node_modules -prune -o \( -name test-cpu.jsonl -o -name test-results.xml \) -print0 |
  xargs -0 --no-run-if-empty cp --parents -t "$reports"
df -h /
exit "$failed"
