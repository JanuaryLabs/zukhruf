import { basename } from 'node:path';

import { type AstNode, isType } from '../authoring/ast.ts';
import { objectProperties } from '../authoring/json-ast.ts';

/** A target of a project configuration: its name and its object. */
export interface Target {
  readonly name: string;
  readonly target: AstNode;
}

/**
 * The project configuration in `manifest`: the whole `project.json`, or the
 * `nx` key of a `package.json`. Nx reads both like `JSON.parse`, so the last
 * of two properties with the same key wins.
 */
function projectConfiguration(
  manifest: AstNode,
  filename: string,
): AstNode | undefined {
  if (basename(filename) !== 'package.json') return manifest;
  const nx = new Map(objectProperties(manifest)).get('nx')?.['value'];
  return isType(nx, 'JSONObjectExpression') ? nx : undefined;
}

/** The targets that the project configuration of `manifest` declares. */
export function projectTargets(manifest: AstNode, filename: string): Target[] {
  const configuration = projectConfiguration(manifest, filename);
  const targets = new Map(objectProperties(configuration)).get('targets');
  return objectProperties(targets?.['value']).flatMap(([name, property]) => {
    const target = property['value'];
    return isType(target, 'JSONObjectExpression') ? [{ name, target }] : [];
  });
}

/** The target configurations of a `targetDefaults` value: one object or an array of them. */
function targetEntries(value: unknown): unknown[] {
  if (!isType(value, 'JSONArrayExpression')) return [value];
  return Array.isArray(value['elements']) ? value['elements'] : [];
}

/**
 * The target defaults of an `nx.json`. A key of `targetDefaults` names a
 * target, a glob or an executor, and its value is a target configuration or,
 * since Nx 22, an array of them that each apply under a `filter`.
 */
export function targetDefaults(nxJson: AstNode): Target[] {
  const defaults = new Map(objectProperties(nxJson)).get('targetDefaults');
  return objectProperties(defaults?.['value']).flatMap(([name, property]) => {
    const value = property['value'];
    return targetEntries(value).flatMap((target) =>
      isType(target, 'JSONObjectExpression') ? [{ name, target }] : [],
    );
  });
}

const RUN_COMMANDS = 'nx:run-commands';

function isString(node: unknown): node is AstNode {
  return isType(node, 'JSONLiteral') && typeof node['value'] === 'string';
}

/**
 * The command lines of a target that `nx:run-commands` runs: the top-level
 * `command`, `options.command`, and each entry of `options.commands`, a line
 * or an object with a `command`. The options of another executor are its own.
 */
export function commandLines(target: AstNode): AstNode[] {
  const keys = new Map(objectProperties(target));
  const executor = keys.get('executor')?.['value'];
  if (
    executor !== undefined &&
    !(isString(executor) && executor['value'] === RUN_COMMANDS)
  ) {
    return [];
  }
  const options = new Map(objectProperties(keys.get('options')?.['value']));
  const commands = options.get('commands')?.['value'];
  const entries: unknown[] =
    isType(commands, 'JSONArrayExpression') &&
    Array.isArray(commands['elements'])
      ? commands['elements']
      : [];
  return [
    keys.get('command')?.['value'],
    options.get('command')?.['value'],
    ...entries.map((entry) =>
      isType(entry, 'JSONObjectExpression')
        ? new Map(objectProperties(entry)).get('command')?.['value']
        : entry,
    ),
  ].filter(isString);
}
