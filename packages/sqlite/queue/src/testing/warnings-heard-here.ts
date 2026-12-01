import { AsyncLocalStorage } from 'node:async_hooks';

const hearers = new AsyncLocalStorage<object>();

// The process 'warning' events whose process.emitWarning ran in the scope,
// or in a callback or promise started in it. The process's warnings also hold
// those of the tests that run beside it (ADR 0026 of @zukhruf/nx), and a
// warning carries no queue or instance to filter by; process.emitWarning
// delivers on a nextTick armed in the context of its caller, so the context
// names the emitter.
export const WarningsHeardHere = {
  async run<T>(
    listener: (warning: Error) => void,
    scope: () => Promise<T>,
  ): Promise<T> {
    const here = {};
    const heard = (warning: Error) => {
      if (hearers.getStore() === here) listener(warning);
    };
    process.on('warning', heard);
    try {
      return await hearers.run(here, scope);
    } finally {
      process.off('warning', heard);
    }
  },
};
