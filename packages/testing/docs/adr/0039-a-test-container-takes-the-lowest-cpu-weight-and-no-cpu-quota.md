# A test container takes the lowest CPU weight and no CPU quota

Superseded on 2026-12-04 (#7036) by [ADR 0047](./0047-a-test-container-gets-no-memory-limit-cpu-weight-or-cpu-quota-from-the-testbed.md): a test container gets no memory limit, CPU weight or CPU quota from the testbed. On CI's 4-CPU runner, weight 1 starved the database servers behind the test processes at weight 100: MySQL started in 37 s against 6.9 s, MariaDB in 26 s against 4.5 s, and the suite took 420 s against 235 s. A weight gives no capacity, and a memory limit hides a test that uses too much memory.

Status: Accepted 2026-11-30 (backlog #6699).

Decision-makers: the zukhruf session of #5682 and #6699 (0392a85c) measured the options. Ezz chose to apply the weight to every test container, not only to the shared servers (AskUserQuestion, 2026-11-30: "All containers"), and set the direction: "yes I want to parallelize everything".

The testbed gives each container `HostConfig.NanoCpus` of 1 CPU when the body sets none (ADR 0013). The limit protects a shared engine from a test container, for example an SSH engine that also runs real applications. A shared database server serves every test process of every repo on the engine at the same time, so under parallel tests all of its work waits for that one CPU.

A probe on devbox (32 CPUs, 64 GB) ran Meddit's real schema build, 74 migrations as its `applySchema` runs them, on one Postgres server of the fixture's shape, several builds at once (`~/.claude/scratch/pg-cpu-proof/drive.mjs`):

| Builds at once     | `--cpus 1` | `--cpus 4` | No limit |
| ------------------ | ---------- | ---------- | -------- |
| 1                  | 10.5 s     | 9.8 s      | 10.1 s   |
| 4                  | 43.6 s     | 11.8 s     | 10.6 s   |
| 8                  | 177 s      | 21.6 s     | 11.5 s   |
| 16 template clones | 1.29 s     | 0.43 s     | 0.27 s   |

With 1 CPU, the server was throttled in 1,774 of 1,781 scheduler periods, and the wall time of the 8 builds equals its CPU time: the builds did not run in parallel at all. The real test traffic of 20 hours on devbox's shared servers rarely reached the quota (the busiest Postgres server: 66 of 60,450 periods), so the gain is for heavy parallel work.

A CPU weight protects without a cap. Linux shares the CPU in proportion to the weights only while containers compete, and a container alone takes every idle CPU (`cpu.weight` of cgroup v2; Docker's `CpuShares`). On devbox, a container with `--cpu-shares 128` beside a container with no setting took 47 CPU-seconds against 241 in 8 s, and alone it took 268, the whole machine (`weight.sh`).

## Decision

The testbed's default resources are `{ Memory: 1 GiB, CpuShares: 2 }`: no CPU quota, and the lowest weight. Kubernetes gives a pod with no CPU request the same: `CPUShares = MinShares = 2` and no quota ([helpers_linux.go](https://github.com/kubernetes/kubernetes/blob/master/pkg/kubelet/cm/helpers_linux.go), `MilliCPUToShares` and `ResourceConfigForPod`). A test container takes each idle CPU of the engine, and a real application on the engine wins each CPU that both want. A body that sets its own `CpuShares` or `NanoCpus` keeps it. `defaults()` gives `{ Labels, HostConfig: { Memory, CpuShares } }`.

## Considered Options

- **Keep `NanoCpus` of 1 CPU.** Eight builds take 177 s each, against 11.5 s.
- **More CPUs for the shared servers only, as a share of the engine's CPUs.** A quota still caps a server on an idle engine, and the other test containers keep the cap. Ezz chose one rule for all containers.
- **No CPU setting, the default weight of 100.** A test container would compete as an equal with the real applications of an SSH engine, so the protection of ADR 0013 would be gone.

## Consequences

- A test container runs as fast as the idle CPUs of the engine allow.
- The fingerprint of each shared server changes, so each machine starts its shared servers once more after the release; the old ones leave after their TTL (ADR 0019).
- A consumer that reads `defaults().HostConfig.NanoCpus` reads `CpuShares` now: deepagents' docker-sandbox test (filed in deepagents).
- The parallel flags that worked around the cap can go (#6729).

## Confirmation

- Tests, green on devbox: `src/docker/testbed.integration.test.ts` "a started container gets 1 GiB, the lowest CPU weight and no CPU quota, or the Memory, NanoCpus and CpuShares of its body"; `src/docker/transport.integration.test.ts` (a dedicated Postgres server has `NanoCpus` 0 and `CpuShares` 2); `src/databases/postgres.integration.test.ts` "a shared server gets the lowest CPU weight and no CPU quota, so the tests that share it use every idle CPU".
- Mutation results, with the `mutate.mjs` of the write-test skill on devbox: 10 of 10 CAUGHT. `RESOURCES` back to `NanoCpus: 1e9`, `RESOURCES` without `CpuShares`, a body that loses to the defaults in `#owned`, and on the `reuse` path of the shared servers: no defaults, an added quota of 1 CPU, and a dropped weight.
- The probes above, and the throttle counters of devbox's shared servers on 2026-11-30.
