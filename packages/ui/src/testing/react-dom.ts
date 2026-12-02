import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act } from 'react';
import type { Root } from 'react-dom/client';

export interface TestRoot extends Root, AsyncDisposable {}

export interface ReactDom extends AsyncDisposable {
  /** A React root in `container`, by default a new div in the body. Disposal unmounts it inside `act`. */
  createRoot(container?: Element): TestRoot;
}

/**
 * Registers happy-dom as the DOM of this process and marks it an act
 * environment, then loads React DOM, which checks for a DOM when it loads. A
 * test loads `@zukhruf/ui` and Base UI only after this resolves, for the same
 * reason. Happy-dom holds one registration per process and React one act
 * scope, so each test file holds one test. Disposal unregisters the DOM.
 */
export async function reactDom(): Promise<ReactDom> {
  GlobalRegistrator.register();
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const { createRoot } = await import('react-dom/client');
  return {
    createRoot(
      container = document.body.appendChild(document.createElement('div')),
    ) {
      const root = createRoot(container);
      return Object.assign(root, {
        async [Symbol.asyncDispose]() {
          await act(async () => root.unmount());
        },
      });
    },
    async [Symbol.asyncDispose]() {
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
      await GlobalRegistrator.unregister();
    },
  };
}
