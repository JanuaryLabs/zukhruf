# A test container gets no memory limit, CPU weight or CPU quota from the testbed

Tests changed on 2026-12-29 (#11961): the tests that the Confirmation names are deleted, except `clickhouse.integration.test.ts`, which shows that the server has no memory limit.

Status: Accepted 2026-12-04 (backlog #7036).

Decision-makers: the zukhruf session of #7036 measured the CPU weight on CI's runner. Ezz chose to remove the weight on every engine, devbox too, and the memory limit with it (2026-12-04): "remove. regarding memory cap I think we should be able to catch those tests that eats the memory instead of holding a limit like this. fixing a root cause instead of hiding it".

Since ADR 0039, the testbed gave each container `HostConfig.CpuShares` of 2 (cgroup v2 `cpu.weight` 1) and `HostConfig.Memory` of 1 GiB when its body set none. The Postgres, MySQL and MariaDB servers took a memory limit of that 1 GiB plus their disk and their connections (ADR 0037, ADR 0042), SQL Server its own limit plus 1 GiB of headroom and its disk, and ClickHouse 2 GiB.

On CI's 4-CPU runner, the test processes run at the default weight of 100, so a database server at weight 1 gets a CPU only when no test process wants one. Its start then took several times as long (`~/.claude/scratch/7036/table.txt`, rows W1 and W100, S1 and S100):

| Start under load | Weight 1 | Weight 100 |
| ---------------- | -------- | ---------- |
| MySQL            | 37 s     | 6.9 s      |
| MariaDB          | 26 s     | 4.5 s      |
| The suite        | 420 s    | 235 s      |

About 9 in 50 CI runs since 436bcd3e failed with `Container … was not ready within 90000 ms` or MariaDB's `Unable to start server`. A weight gives no capacity: it only orders the CPU while containers compete. A memory limit hides a test that uses too much memory, as an OOM kill or a full tmpfs far from its cause, instead of finding it.

## Decision

The testbed adds no resources to a body: no `Memory`, no `CpuShares` and no `NanoCpus`. A body's own `HostConfig` reaches the engine as it is. `defaults()` gives `{ Labels }`.

No database fixture sets a container memory limit or `MemorySwappiness`. Each server keeps its own configuration: Postgres's `max_connections` and `max_wal_size`, MySQL's and MariaDB's `--max-connections`, the tmpfs size of each data directory, and SQL Server's `MSSQL_MEMORY_LIMIT_MB`, all computed as before from the engine's memory or CPUs (ADR 0037, ADR 0042).

## Considered Options

- **Keep the weight, raise it on CI only.** A weight still gives no capacity, and a rule per engine is two rules. Ezz chose one rule: no weight.
- **Keep the memory limits.** They hide the tests that use too much memory. Finding those tests is a separate item.
- **Keep `MemorySwappiness: 0`.** It acts only inside a cgroup's memory limit on cgroup v1; on devbox (cgroup v2) the engine discards it with "Your kernel does not support memory swappiness capabilities".

## Consequences

- A test container competes for the CPU as an equal with the other processes of the engine. On an SSH engine that also runs real applications, ADR 0013's protection is gone.
- A test that uses too much memory takes it from the engine, until the engine's own limit stops it.
- The fingerprint of each shared server changes, because its create request changes, so each machine starts its shared servers once more after the release; the old ones leave after their TTL (ADR 0019).
- A consumer that reads `defaults().HostConfig` gets a type error.

## Confirmation

- Tests: `src/docker/testbed.integration.test.ts` "a started container gets no memory limit, CPU quota or CPU weight from the testbed, and the Memory, NanoCpus and CpuShares of its body as they are"; `src/docker/transport.integration.test.ts` (a dedicated Postgres server); `src/databases/postgres.integration.test.ts` "a shared server has no memory limit, CPU quota or CPU weight …"; the shared-server tests of `mysql`, `mariadb` and `sqlserver.integration.test.ts`; `clickhouse.integration.test.ts`.
- Mutation results, with the `mutate.mjs` of the write-test skill on devbox: 10 of 10 CAUGHT. `#owned` with 1 GiB and weight 2 back, with the weight only, and with the body's values losing to the testbed's; `reuse` with the weight back and with 1 GiB back; and a `Memory` back in the body of Postgres, MySQL, MariaDB, SQL Server and ClickHouse.
- The measurements above, from #7036.
