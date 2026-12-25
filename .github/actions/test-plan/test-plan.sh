#!/usr/bin/env bash
set -euo pipefail

case "$SELECTION" in
  affected | run-many) ;;
  *)
    echo "::error::selection is '$SELECTION', not 'affected' or 'run-many'"
    exit 1
    ;;
esac

reports="$RUNNER_TEMP/test-plan"
mkdir -p "$reports"

# <owner>/<repository>/.github/workflows/<file>@<ref>
workflow="${GITHUB_WORKFLOW_REF%%@*}"
workflow="${workflow##*/}"

# The reports of the last five completed pushes that ran tests, and of the
# newest full run: only a full run skips the Nx cache, so only it has the time
# of every build. Both whatever their result: the planner leaves out a task that
# failed or was skipped, and with green runs alone a streak of red ones left no
# reports (#10186). A plan with no reports still runs every test.
earlier_runs() {
  local branch reported
  branch="$(gh api "repos/$GH_REPO" --jq .default_branch)"
  runs() { gh run list --workflow "$workflow" --branch "$branch" --json databaseId,event "$@"; }
  reported="$(gh api "repos/$GH_REPO/actions/artifacts?per_page=100" \
    --jq '.artifacts[] | select((.name | startswith("test-")) and (.expired | not)) | .workflow_run.id')"
  runs --event push --status completed --limit 50 --jq '.[].databaseId' |
    { grep -Fxf <(echo "$reported") || true; } | sed -n '1,5p'
  runs --status completed --limit 50 \
    --jq '[.[] | select(.event == "workflow_dispatch" or .event == "schedule")][0].databaseId // empty'
}
earlier="$(earlier_runs)" ||
  echo "::warning::GitHub gave no list of the earlier runs of $workflow"
for run in $(sort -u <<< "$earlier"); do
  gh run download "$run" --pattern 'test-*' --dir "$reports/$run" ||
    echo "Run $run has no test reports" &
done
wait

# In a file and not on stdout, where a plugin or a config that Nx loads may
# print too: deepagents' docs site prints "[MDX] generated files" there.
graph="$RUNNER_TEMP/test-plan-graph.json"
npx nx "$SELECTION" -t test ${EXCLUDE:+--exclude="$EXCLUDE"} --graph="$graph"

# The planner sits beside this action in the repository's copy, which has no
# node_modules, so it imports only Node's own modules.
node "$GITHUB_ACTION_PATH/../../../tools/test-split/src/main.ts" \
  --profiles "$reports" --target-minutes "$TARGET_MINUTES" \
  --max-machines "$MAX_MACHINES" --cpus "$(nproc)" \
  < "$graph" >> "$GITHUB_OUTPUT"
