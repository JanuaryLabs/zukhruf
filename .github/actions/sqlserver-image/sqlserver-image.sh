#!/usr/bin/env bash
set -euo pipefail

package="$(node -p "path.dirname(require.resolve('@zukhruf/testing/package.json'))")" || {
  echo "::error::@zukhruf/testing is not installed: run setup-workspace first"
  exit 1
}
# A published package holds the Dockerfile in dist, and zukhruf's own checkout in src.
dockerfile="$(find -L "$package/dist" "$package/src" -path '*/sqlserver-full-text-search.image/Dockerfile' -print -quit 2> /dev/null || true)"
[ -n "$dockerfile" ] || {
  echo "::error::$package holds no Dockerfile of the SQL Server image"
  exit 1
}

# SqlServer looks for this tag (serverImage of @zukhruf/testing's sqlserver.ts).
hash="$(sha256sum "$dockerfile" | cut -c1-12)"
image="zukhruf-testing-sqlserver-fts:$hash"
scope="sqlserver-fts-$hash"

# The engine's own builder, so the image is on the engine when the build ends.
build() {
  docker buildx build --builder default --platform linux/amd64 --provenance=false \
    --tag "$image" "$@" "$(dirname "$dockerfile")"
}
export -f build
export image dockerfile

# A runner read the cache at 0.2 MB/s once, and the build held the job to its end.
timeout 300 bash -c 'build "$@"' _ \
  --cache-from "type=gha,scope=$scope" --cache-to "type=gha,scope=$scope,mode=max" || {
  echo "::warning::The build with the cache failed or took over 5 minutes: building without it"
  timeout 600 bash -c 'build "$@"' _
}
