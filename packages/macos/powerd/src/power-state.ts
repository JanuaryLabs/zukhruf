import { z } from 'zod';

/** What the system can do now, in powerd's words (ADR 0001). */
export type SystemPowerState = 'fullWake' | 'darkWake' | 'sleep';

/** What feeds the Mac now, from IOPSGetProvidingPowerSourceType. */
export type PowerSource = 'ac' | 'battery' | 'ups';

/** The four levels of Foundation's NSProcessInfoThermalState. */
export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical';

export interface PowerState {
  readonly system: SystemPowerState;
  readonly source: PowerSource;
  readonly thermal: ThermalState;
}

export interface PowerStateChange {
  readonly previous: PowerState;
  readonly current: PowerState;
}

const powerState = z.object({
  system: z.enum(['fullWake', 'darkWake', 'sleep']),
  source: z.enum(['ac', 'battery', 'ups']),
  thermal: z.enum(['nominal', 'fair', 'serious', 'critical']),
}) satisfies z.ZodType<PowerState>;

/** The first line of the helper (ADR 0003). */
export const stateLine = z.object({ state: powerState });

/** Each later line of the helper (ADR 0003). */
export const eventLine = z.union([
  z.object({ change: powerState }),
  z.object({
    willSleep: z.object({
      id: z.int().nonnegative(),
      from: z.enum(['fullWake', 'darkWake']),
    }),
  }),
]);
