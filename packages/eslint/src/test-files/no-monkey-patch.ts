import type { Rule, Scope } from 'eslint';

import {
  type AstNode,
  argumentsOf,
  identifierName,
  isAstNode,
  isType,
  propertyName,
} from '../authoring/ast.ts';
import {
  dispatchesByScope,
  referencedVariable,
  unwrap,
} from './scoped-dispatch.ts';

/** The calls that replace a member of the object of their first argument. */
const MEMBER_REPLACERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // node:test's MockTracker, as `mock.method` or `t.mock.method`.
  ['mock', new Set(['method', 'property', 'getter', 'setter'])],
  ['vi', new Set(['spyOn'])],
  ['jest', new Set(['spyOn', 'replaceProperty'])],
  [
    'Object',
    new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']),
  ],
  ['Reflect', new Set(['set', 'defineProperty', 'deleteProperty'])],
]);

/** The fields of a property descriptor that install a member. */
const DESCRIPTOR_VALUES = new Set(['value', 'get', 'set']);

/** The calls whose result is the prototype of their argument. */
const PROTOTYPE_OF = new Set(['Object', 'Reflect']);

/** The free names of a CommonJS module: its own exports, not shared ones. */
const MODULE_SCOPE = new Set(['module', 'exports']);

/** The calls of `process` that change a setting of the whole process, and the setting. */
const PROCESS_SETTERS: ReadonlyMap<string, string> = new Map([
  ['chdir', 'the current folder'],
  ['umask', 'the umask'],
]);

const NODE_PROCESS = new Set<unknown>(['process', 'node:process']);

/** `import('x')`, `await import('x')` and `require('x')`: a module object. */
function isModuleLoad(init: unknown): boolean {
  const value = isType(init, 'AwaitExpression') ? init['argument'] : init;
  return (
    isType(value, 'ImportExpression') ||
    (isType(value, 'CallExpression') &&
      identifierName(value['callee']) === 'require')
  );
}

/** A replacement of members of `object` by `values`, the new members. */
interface Replacement {
  readonly object: unknown;
  /** The one member it writes, when its name is a constant; none for several or a computed one. */
  readonly member: string | undefined;
  readonly values: readonly unknown[];
  /** Whether it can set a value once for the file: a write of one member, not a mock. */
  readonly canSet: boolean;
}

/** The writes of one member that can set a value for the file: `x.y = …`, `defineProperty(x, 'y', …)`, `Reflect.set(x, 'y', …)`. */
const SETTERS = new Set([
  'Object.defineProperty',
  'Reflect.defineProperty',
  'Reflect.set',
]);

/** The calls that name the one member they write in their second argument. */
const ONE_MEMBER = new Set([...SETTERS, 'Reflect.deleteProperty']);

/** The name of a member: an identifier, or a string or number literal. */
function memberName(key: unknown, computed: boolean): string | undefined {
  if (!computed) return identifierName(key);
  return isType(key, 'Literal') &&
    (typeof key['value'] === 'string' || typeof key['value'] === 'number')
    ? String(key['value'])
    : undefined;
}

/** The functions that a property descriptor installs: its value, get and set. */
function descriptorValues(descriptor: unknown): unknown[] {
  const node = unwrap(descriptor);
  const properties = isType(node, 'ObjectExpression') ? node['properties'] : [];
  return (Array.isArray(properties) ? properties : []).flatMap(
    (property: unknown) =>
      isType(property, 'Property') &&
      DESCRIPTOR_VALUES.has(identifierName(property['key']) ?? '')
        ? [property['value']]
        : [],
  );
}

/** The new members of `owner.method(object, …arguments)`; none for a mock, a delete or a prototype swap. */
function installedValues(
  owner: string,
  method: string,
  rest: readonly unknown[],
): unknown[] {
  if (owner === 'Object' && method === 'assign') return [...rest];
  if (method === 'defineProperty') return descriptorValues(rest[1]);
  if (owner === 'Reflect' && method === 'set') return [rest[1]];
  return [];
}

/** The replacement that `call` makes, when it is one of MEMBER_REPLACERS. */
function replacement(call: Rule.Node): Replacement | undefined {
  if (call.type !== 'CallExpression') return undefined;
  const callee = unwrap(call.callee);
  if (!isType(callee, 'MemberExpression') || callee['computed'] !== false) {
    return undefined;
  }
  const method = identifierName(callee['property']);
  const owner = callee['object'];
  const ownerName = isType(owner, 'MemberExpression')
    ? identifierName(owner['property'])
    : identifierName(owner);
  // Only node:test's tracker is reached as a member (`t.mock`).
  if (isType(owner, 'MemberExpression') && ownerName !== 'mock') {
    return undefined;
  }
  if (method === undefined || ownerName === undefined) return undefined;
  if (MEMBER_REPLACERS.get(ownerName)?.has(method) !== true) return undefined;
  const [object, ...rest] = call.arguments;
  const name = `${ownerName}.${method}`;
  return {
    object,
    member: ONE_MEMBER.has(name) ? memberName(rest[0], true) : undefined,
    values: installedValues(ownerName, method, rest),
    canSet: SETTERS.has(name),
  };
}

/**
 * What makes `object` one value for the whole process, in words for the
 * report: an imported module or binding, a global, the prototype of one, or
 * a prototype read with `getPrototypeOf`. None for an object that the file
 * makes itself, a class of its own and its prototype too, which only the
 * file's own code reaches.
 */
function sharedOwner(
  context: Rule.RuleContext,
  object: unknown,
): string | undefined {
  const path: string[] = [];
  let node = unwrap(object);
  while (isType(node, 'MemberExpression')) {
    const property =
      node['computed'] === false ? identifierName(node['property']) : '';
    path.unshift(property ?? '');
    node = unwrap(node['object']);
  }
  if (isType(node, 'CallExpression')) {
    const callee = unwrap(node['callee']);
    const isPrototypeOf =
      isType(callee, 'MemberExpression') &&
      identifierName(callee['property']) === 'getPrototypeOf' &&
      PROTOTYPE_OF.has(identifierName(callee['object']) ?? '');
    return isPrototypeOf ? 'a prototype' : undefined;
  }
  const owner = sharedBinding(context, node, path);
  if (owner === undefined) return undefined;
  return path.includes('prototype') ? `the prototype of ${owner}` : owner;
}

/** A name the file never declares, or a global that the config or the TypeScript lib declares. */
function isGlobal(variable: Scope.Variable): boolean {
  return variable.defs.length === 0;
}

/** `the global x` or `the imported x` for the identifier at the root of a member chain. */
function sharedBinding(
  context: Rule.RuleContext,
  node: unknown,
  path: readonly string[],
): string | undefined {
  if (!isType(node, 'Identifier')) return undefined;
  const name = identifierName(node);
  if (name === undefined || MODULE_SCOPE.has(name)) return undefined;
  // process.env is the concern of no-process-env-write.
  if (name === 'process' && path[0] === 'env') return undefined;
  const variable = referencedVariable(context, node);
  if (variable === undefined) return undefined;
  if (variable === null || isGlobal(variable)) return `the global ${name}`;
  const isModule = variable.defs.some(
    (definition) =>
      definition.type === 'ImportBinding' ||
      (definition.type === 'Variable' && isModuleLoad(definition.node.init)),
  );
  return isModule ? `the imported ${name}` : undefined;
}

/** Node's `process`: the global, `globalThis.process` or an import of `node:process`. */
function isProcess(context: Rule.RuleContext, object: unknown): boolean {
  const node = unwrap(object);
  if (isType(node, 'MemberExpression')) {
    const root = unwrap(node['object']);
    return (
      propertyName(node) === 'process' &&
      isType(root, 'Identifier') &&
      sharedBinding(context, root, []) === 'the global globalThis'
    );
  }
  if (!isType(node, 'Identifier')) return false;
  const variable = referencedVariable(context, node);
  if (variable === undefined) return false;
  if (variable === null || isGlobal(variable)) {
    return identifierName(node) === 'process';
  }
  return variable.defs.some(
    (definition) =>
      definition.type === 'ImportBinding' &&
      NODE_PROCESS.has(definition.parent.source.value),
  );
}

/** The setting of the whole process that `call` changes, such as `the umask`. */
function changedSetting(
  context: Rule.RuleContext,
  call: AstNode,
): string | undefined {
  const callee = unwrap(call['callee']);
  // Without an argument, umask only reads, and chdir needs one.
  return argumentsOf(call).length > 0 &&
    isType(callee, 'MemberExpression') &&
    isProcess(context, callee['object'])
    ? PROCESS_SETTERS.get(propertyName(callee) ?? '')
    : undefined;
}

/** The values that a setting can hold: no function, so nothing for a test to fake. */
const CONSTANTS = new Set(['Infinity', 'NaN', 'undefined']);

/** A literal, a template, Infinity, NaN or undefined, or an operation on them. */
function isPlainValue(value: unknown): boolean {
  const node = unwrap(value);
  if (isType(node, 'Literal') || isType(node, 'TemplateLiteral')) return true;
  if (isType(node, 'UnaryExpression')) return isPlainValue(node['argument']);
  if (isType(node, 'BinaryExpression')) {
    return isPlainValue(node['left']) && isPlainValue(node['right']);
  }
  return CONSTANTS.has(identifierName(node) ?? '');
}

/** A statement of the module itself, outside every function, test and hook: it runs once, when the file loads. */
function isTopLevelStatement(node: Rule.Node): boolean {
  const statement = node.parent;
  return (
    isType(statement, 'ExpressionStatement') &&
    isType(statement['parent'], 'Program')
  );
}

/**
 * `process.exitCode = …`: a program sets how its own process ends, as Node
 * documents it, and a test-support program run as a child process does so.
 * It installs no fake, so no test beside it reads a changed behaviour.
 */
function isExitCode(target: unknown): boolean {
  return (
    isType(target, 'MemberExpression') &&
    identifierName(unwrap(target['object'])) === 'process' &&
    memberName(target['property'], target['computed'] === true) === 'exitCode'
  );
}

/** A write of a member of a shared object, kept until the file is read to its end. */
interface SharedWrite {
  readonly node: Rule.Node;
  readonly owner: string;
  /** The source of the written object, which names it for each write of the file. */
  readonly object: string;
  readonly member: string | undefined;
  readonly scoped: boolean;
  /** A plain value written once at the top level of the module. */
  readonly setting: boolean;
}

/**
 * Tests run concurrently, and a module, a global and a prototype are one
 * object for the whole process: a test that replaces a member of one (monkey
 * patching) changes it while the tests beside it run, and a restore cannot
 * undo what they did meanwhile. #8550 sets the order: make the condition real,
 * or let the code take the dependency as an input. A fake function is the last
 * resort, and then it dispatches through the scope of its test
 * (`dispatchesByScope`), so it reaches no other test; node:test's mock.method
 * never does, so it is reported on a shared object whatever it installs. A
 * value that is no function (a process setting such as Error.stackTraceLimit)
 * is the same for every test only when the module sets it once, at its top
 * level, and never writes it again. An assignment to process.exitCode sets how
 * the process ends and fakes nothing, so it passes anywhere.
 *
 * A call can change the whole process too: process.chdir, and process.umask
 * with a mask. The tests beside it then resolve paths against another folder, or
 * make files with other permissions. Such a call is reported at the top level
 * too: a child process has settings of its own. No inline directive switches the
 * rule off (zukhruf/base sets noInlineConfig, #3530).
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a test that changes a member of a module, a global or a prototype, or a setting of the process such as its current folder, while the other tests of the process run',
    },
    schema: [],
    messages: {
      matched:
        'This changes a member of {{owner}}, one object for the whole process, while the tests beside this one run. Make the condition real (a real file, server or child process), or let the code take the dependency as an input. Only as a last resort, install a fake that dispatches through the scope of its test: a function that reads getTestContext() of node:test (the whole test) or getStore() of an AsyncLocalStorage that the test runs its Act in. A setting that is no function is set once, as a statement at the top level of the module, and never written, deleted or restored again.',
      processSetting:
        'This changes {{setting}} of the whole process, while the tests beside this one run. Run that part in a child process, which has its own folder and umask, or let the code take the value, such as the folder, as an input.',
    },
  },
  create(context) {
    const writes: SharedWrite[] = [];
    const record = (node: Rule.Node, replaced: Replacement) => {
      const owner = sharedOwner(context, replaced.object);
      if (owner === undefined) return;
      const object = unwrap(replaced.object);
      const [value, ...others] = replaced.values;
      writes.push({
        node,
        owner,
        object: isAstNode(object) ? context.sourceCode.getText(object) : '',
        member: replaced.member,
        scoped: dispatchesByScope(context, replaced.values),
        setting:
          replaced.canSet &&
          others.length === 0 &&
          isPlainValue(value) &&
          isTopLevelStatement(node),
      });
    };
    const writesAgain = (write: SharedWrite) =>
      writes.some(
        (other) =>
          other !== write &&
          other.object === write.object &&
          (other.member === undefined || other.member === write.member),
      );
    return {
      AssignmentExpression(node) {
        const target = unwrap(node.left);
        if (!isType(target, 'MemberExpression') || isExitCode(target)) return;
        record(node, {
          object: target['object'],
          member: memberName(target['property'], target['computed'] === true),
          values: [node.right],
          canSet: node.operator === '=',
        });
      },
      UnaryExpression(node) {
        const target = unwrap(node.argument);
        if (node.operator !== 'delete' || !isType(target, 'MemberExpression')) {
          return;
        }
        record(node, {
          object: target['object'],
          member: memberName(target['property'], target['computed'] === true),
          values: [],
          canSet: false,
        });
      },
      CallExpression(node) {
        const replaced = replacement(node);
        if (replaced !== undefined) record(node, replaced);
        const setting = isAstNode(node)
          ? changedSetting(context, node)
          : undefined;
        if (setting !== undefined) {
          context.report({
            node,
            messageId: 'processSetting',
            data: { setting },
          });
        }
      },
      'Program:exit'() {
        for (const write of writes) {
          if (write.scoped) continue;
          if (
            write.setting &&
            write.member !== undefined &&
            !writesAgain(write)
          ) {
            continue;
          }
          context.report({
            node: write.node,
            messageId: 'matched',
            data: { owner: write.owner },
          });
        }
      },
    };
  },
};

export default rule;
