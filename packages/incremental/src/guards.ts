import type { RemovalPolicy } from './stage.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRemovalPolicy(value: unknown): value is RemovalPolicy {
  return value === 'delete' || value === 'retain';
}
