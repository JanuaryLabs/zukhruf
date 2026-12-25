import {
  type Distribution,
  type RunningManager,
  type WrittenFile,
  loadUnitFiles,
  runProgram,
  startMachine,
} from './machine.ts';
import { WAIT_FOR } from './wait-for.ts';

/** A proof on the real systemd: the unit files that must be there, and a program that runs against the manager that holds them. */
interface HandleProof {
  running: RunningManager;
  /** What the manager has loaded before the module runs. */
  files: readonly WrittenFile[];
  /** Gets `assert`, `systemd` (the package), `manager`, the running one, and the waits of `WAIT_FOR`, and asserts what the calls give. */
  module: string;
}

/** A behavior of the handle of a unit. `outcome` is for the title, which the test file gives to `test()`. */
export interface HandleRow extends HandleProof {
  outcome: string;
}

/** Runs a proof in a machine of its own, and rejects when an assertion of the module fails. */
export async function proveOnMachine(
  distribution: Distribution,
  { running, files, module }: HandleProof,
  signal: AbortSignal,
): Promise<void> {
  // Arrange
  await using machine = await startMachine(distribution, signal);
  await loadUnitFiles(machine, running, files);

  // Act and assert
  await runProgram(
    machine,
    running.login,
    `
      import assert from 'node:assert/strict';
      import * as systemd from '@zukhruf/systemd';
      const manager = new systemd.Manager(['${running.scope}'], { env: process.env, clock: globalThis });
      ${WAIT_FOR}
      ${module}
    `,
  );
}
