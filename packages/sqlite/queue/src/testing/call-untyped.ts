import type { JobQueue } from '../index.ts';

// Calls a method of the queue with arguments that its types refuse, as a
// JavaScript caller can. A throw of the method is a rejection here.
export async function callUntyped(
  queue: JobQueue,
  method: keyof JobQueue,
  ...args: unknown[]
): Promise<unknown> {
  const called: unknown = Reflect.get(queue, method);
  if (typeof called !== 'function') {
    throw new TypeError(`The queue has no method ${method}`);
  }
  const answer: unknown = await Reflect.apply(called, queue, args);
  return answer;
}
