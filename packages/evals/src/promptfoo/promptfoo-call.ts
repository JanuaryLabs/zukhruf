import type { Call } from '../scoring/run-log.ts';
import type { PromptfooResult } from './promptfoo-samples.ts';

// The call part of a row (ADR 0012): its call, replayed when promptfoo
// answered it from its cache, else new, with the latency promptfoo measured.
export class PromptfooCall {
  from(result: PromptfooResult): { readonly call: Call } {
    return {
      call:
        result.response?.cached === true
          ? { replayed: true }
          : { replayed: false, latencyMs: result.latencyMs },
    };
  }
}
