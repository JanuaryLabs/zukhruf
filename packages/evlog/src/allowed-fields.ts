import type { WideEvent } from 'evlog';

type FieldTree = Map<string, FieldTree>;

// The tree of an AllowedFields, which the class gives in its static block, so
// the public class shows only its constructor and RemoteSink still reads it.
const bridge: { tree: (allowed: AllowedFields) => FieldTree } = {
  tree: () => {
    throw new Error('evlog: the AllowedFields class has not loaded');
  },
};

// The dotted keys of a wide event that may leave the machine through one
// remote sink: error.name is the name under error. An error keeps only its
// listed leaves, because a database message can echo the values it failed on;
// an object leaves only through its listed leaves, because it would flatten
// to keys nobody listed. The four fields every record needs always stay.
export class AllowedFields {
  readonly #tree: FieldTree = new Map();

  static {
    bridge.tree = (allowed) => allowed.#tree;
  }

  constructor(keys: readonly string[]) {
    for (const key of keys) {
      key.split('.').reduce<FieldTree>((node, segment) => {
        const child: FieldTree =
          node.get(segment) ?? new Map<string, FieldTree>();
        node.set(segment, child);
        return child;
      }, this.#tree);
    }
  }
}

export function projectEvent(
  allowed: AllowedFields,
  event: WideEvent,
): WideEvent {
  return {
    ...pick(event, bridge.tree(allowed)),
    timestamp: event.timestamp,
    level: event.level,
    service: event.service,
    environment: event.environment,
  };
}

function pick(source: object, fields: FieldTree): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const [key, children] of fields) {
    const value: unknown = Reflect.get(source, key);
    if (children.size > 0) {
      if (typeof value !== 'object' || value === null) continue;
      const inner = pick(value, children);
      if (Object.keys(inner).length > 0) picked[key] = inner;
    } else if (isLeaf(value)) {
      picked[key] = value;
    }
  }
  return picked;
}

function isLeaf(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(isScalar);
  return isScalar(value);
}

function isScalar(value: unknown): boolean {
  return value !== undefined && value !== null && typeof value !== 'object';
}
