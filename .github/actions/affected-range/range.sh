#!/bin/sh
set -eu

# Prints the base and head of the range that nx affected compares.
#
# The base is the commit of the last successful run (the first argument; empty
# when there is none). A release tag is never the base: a release does not wait
# for CI (zukhruf ADR 0007), so its tag can be on a commit that no run checked
# or deployed, and a base there would hide that commit from every later run
# (zukhruf #8378). With no successful run, the base is the empty tree: every
# file differs, so every project is affected, and the caller needs no second
# command for a first run.
base="${1:-}"

if [ -z "$base" ]; then
  base="$(git hash-object -t tree /dev/null)"
fi

echo "base=$base"
echo "head=$(git rev-parse HEAD)"
