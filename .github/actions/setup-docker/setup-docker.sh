#!/usr/bin/env bash
set -euo pipefail

[[ "$MIN_FREE_GB" =~ ^[0-9]+$ ]] || {
  echo "::error::min-free-gb is '$MIN_FREE_GB', not a whole number of GB"
  exit 1
}

# Docker Hub limits anonymous pulls by address, and runners share addresses.
# The engine asks Docker Hub itself when the mirror has no answer.
config=/etc/docker/daemon.json
[ -f "$config" ] || echo '{}' | sudo tee "$config" > /dev/null
jq '."registry-mirrors" = ["https://mirror.gcr.io"]' "$config" > "$RUNNER_TEMP/daemon.json"
sudo cp "$RUNNER_TEMP/daemon.json" "$config"
# A reload, not a restart: a restart would end the job's service containers.
sudo systemctl reload docker
mirrored() { docker info --format '{{json .RegistryConfig.Mirrors}}' | grep -F mirror.gcr.io; }
for _ in $(seq 1 20); do
  mirrored && break
  sleep 0.5
done
mirrored > /dev/null || {
  echo "::error::The engine did not take the mirror"
  exit 1
}

free="$(df --output=avail --block-size=1G / | tail -1 | tr -d ' ')"
if [ "$free" -ge "$MIN_FREE_GB" ]; then
  echo "$free GB free, $MIN_FREE_GB GB needed: nothing to delete"
  exit 0
fi
# The deletes take one to three minutes, so they go on beside the next steps.
echo "$free GB free, $MIN_FREE_GB GB needed: deleting the preinstalled toolchains beside the next steps"
nohup sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL > /dev/null 2>&1 &
