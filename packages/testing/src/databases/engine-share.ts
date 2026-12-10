import type { DockerTestbed } from '../docker/testbed.ts';

/**
 * An eighth of the engine's memory, in bytes: what a shared server takes for
 * each resource that it sizes from the engine, its data directory and its
 * connections (ADR 0037, ADR 0042). A tmpfs and a memory limit take memory only
 * for what is used, so the share is a limit, not a reservation. An engine that
 * cannot read its memory reports 0 (moby daemon/info.go), and the reference
 * makes the field optional, so such an engine gets each resource's minimum.
 */
export async function engineShare(docker: DockerTestbed): Promise<number> {
  const { MemTotal = 0 } = await (await docker.client()).info();
  return MemTotal / 8;
}

/**
 * The data directory of a shared server, in MiB: the engine's share, and
 * never less than the engine's own minimum (ADR 0037, ADR 0042, ADR 0052).
 */
export function dataMebibytes(share: number, minimum: number): number {
  return Math.max(minimum, Math.floor(share / 2 ** 20));
}
