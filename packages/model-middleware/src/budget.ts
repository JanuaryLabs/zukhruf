import type {
  EmbeddingModelV4Middleware,
  ImageModelV4Middleware,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';

import { errors } from './calls/errors.ts';
import type { DecisionModelMiddleware } from './decision.ts';
import type { RerankingModelMiddleware } from './reranking.ts';
import type { SpeechModelMiddleware } from './speech.ts';
import type { TranscriptionModelMiddleware } from './transcription.ts';

/** The limits of a usage budget: a count of calls, of tokens, or both. */
export type UsageLimits =
  | { readonly maxCalls: number }
  | { readonly maxTokens: number }
  | { readonly maxCalls: number; readonly maxTokens: number };

// The middlewares of this file reach the state of a budget through the bridge,
// which the class fills in its static block, so a host cannot start or charge
// a call of a budget by hand.
const bridge: {
  start: (budget: UsageBudget) => void;
  charge: (budget: UsageBudget, tokens: number) => void;
} = {
  start: () => {
    throw new Error('model-middleware: the UsageBudget class has not loaded');
  },
  charge: () => {
    throw new Error('model-middleware: the UsageBudget class has not loaded');
  },
};

function limit(name: string, value: number): number {
  if (!(Number.isInteger(value) && value >= 0))
    throw new RangeError(
      `A usage budget's ${name} must be an integer of 0 or more, not ${value}`,
    );
  return value;
}

/**
 * The calls and the tokens that one run may spend, across every model whose
 * budget middleware holds it. A call counts when it starts, so calls that run
 * at once cannot pass `maxCalls`. The tokens that a call reports are charged
 * when it answers, so the calls that run at once can pass `maxTokens` by their
 * own tokens. Once a limit is reached, every call through the budget rejects
 * with `BudgetExceededError` before it reaches its model.
 */
export class UsageBudget {
  readonly #maxCalls: number;
  readonly #maxTokens: number;
  #calls = 0;
  #tokens = 0;

  static {
    bridge.start = (budget) => {
      if (budget.#tokens >= budget.#maxTokens)
        throw new BudgetExceededError(budget, {
          unit: 'tokens',
          allowed: budget.#maxTokens,
          spent: budget.#tokens,
        });
      if (budget.#calls >= budget.#maxCalls)
        throw new BudgetExceededError(budget, {
          unit: 'calls',
          allowed: budget.#maxCalls,
          spent: budget.#calls,
        });
      budget.#calls++;
    };
    bridge.charge = (budget, tokens) => {
      budget.#tokens += tokens;
    };
  }

  constructor(limits: UsageLimits) {
    this.#maxCalls =
      'maxCalls' in limits ? limit('maxCalls', limits.maxCalls) : Infinity;
    this.#maxTokens =
      'maxTokens' in limits ? limit('maxTokens', limits.maxTokens) : Infinity;
  }

  /** The calls that have started, each retry of the AI SDK too. */
  get calls(): number {
    return this.#calls;
  }

  /** The tokens that the answered calls reported. */
  get tokens(): number {
    return this.#tokens;
  }

  /** The calls that may still start: `Infinity` with no `maxCalls`. */
  get remainingCalls(): number {
    return this.#maxCalls - this.#calls;
  }

  /** The tokens that may still be spent, at least 0: `Infinity` with no `maxTokens`. */
  get remainingTokens(): number {
    return Math.max(0, this.#maxTokens - this.#tokens);
  }
}

/**
 * The call was refused before it reached its model, because its usage budget
 * is spent. The run is over: a retry is refused too, so the AI SDK does not
 * retry it, as it retries an `APICallError` whose `isRetryable` is true only.
 */
export class BudgetExceededError extends Error {
  override readonly name = 'BudgetExceededError';
  static {
    errors.brand(this, 'BudgetExceededError');
  }
  /** The budget that refused the call. */
  readonly budget: UsageBudget;

  constructor(
    budget: UsageBudget,
    {
      unit,
      allowed,
      spent,
    }: {
      readonly unit: 'calls' | 'tokens';
      readonly allowed: number;
      readonly spent: number;
    },
  ) {
    super(
      `The usage budget allows ${allowed} ${unit}, and ${spent} ${unit === 'calls' ? 'have started' : 'are spent'}`,
    );
    this.budget = budget;
  }
}

/** The options of each budget middleware. */
export type BudgetOptions = {
  /** The budget of the run; the models of one run share one. */
  readonly budget: UsageBudget;
};

/** Starts a call of the budget, then calls the model. */
async function counted<Result>(
  budget: UsageBudget,
  call: () => PromiseLike<Result>,
): Promise<Result> {
  bridge.start(budget);
  return await call();
}

/** Starts a call of the budget, calls the model and charges its tokens. */
async function charged<Result>(
  budget: UsageBudget,
  call: () => PromiseLike<Result>,
  tokensOf: (result: Result) => number,
): Promise<Result> {
  const result = await counted(budget, call);
  bridge.charge(budget, tokensOf(result));
  return result;
}

const languageTokens = ({ inputTokens, outputTokens }: LanguageModelV4Usage) =>
  (inputTokens.total ?? 0) + (outputTokens.total ?? 0);

/**
 * Spends the budget on the calls of a language model: a `doGenerate` call
 * charges the input and the output tokens of its `usage`, and a `doStream`
 * call those of its `finish` part when the part arrives. A stream that ends
 * without a `finish` part charges no tokens.
 */
export function budgetMiddleware({
  budget,
}: BudgetOptions): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate }) =>
      charged(budget, doGenerate, ({ usage }) => languageTokens(usage)),
    async wrapStream({ doStream }) {
      bridge.start(budget);
      const { stream, ...result } = await doStream();
      return {
        ...result,
        stream: stream.pipeThrough(
          new TransformStream<
            LanguageModelV4StreamPart,
            LanguageModelV4StreamPart
          >({
            transform(part, controller) {
              if (part.type === 'finish')
                bridge.charge(budget, languageTokens(part.usage));
              controller.enqueue(part);
            },
          }),
        ),
      };
    },
  };
}

/** Spends the budget on the `doEmbed` calls of an embedding model and their `usage.tokens`. */
export function embeddingBudgetMiddleware({
  budget,
}: BudgetOptions): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapEmbed: ({ doEmbed }) =>
      charged(budget, doEmbed, ({ usage }) => usage?.tokens ?? 0),
  };
}

/**
 * Spends the budget on the `doRerank` calls of a reranking model. A reranking
 * result reports no tokens, so the calls count, and `maxTokens` refuses them
 * only once the other models of the budget spent the tokens.
 */
export function rerankingBudgetMiddleware({
  budget,
}: BudgetOptions): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapRerank: ({ doRerank }) => counted(budget, doRerank),
  };
}

/**
 * Spends the budget on the `doDecide` calls of a decision model and the input
 * and output tokens of their `usage`. Put it after
 * `decisionBatchingMiddleware`, next to the model, so that it counts the
 * merged calls that reach the server, not their callers.
 */
export function decisionBudgetMiddleware({
  budget,
}: BudgetOptions): DecisionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapDecide: ({ doDecide }) =>
      charged(
        budget,
        doDecide,
        ({ usage }) => (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
      ),
  };
}

/**
 * Spends the budget on the `doGenerate` calls of an image model and the tokens
 * of their `usage`: its `totalTokens`, or the input and the output tokens when
 * the provider gives no total.
 */
export function imageBudgetMiddleware({
  budget,
}: BudgetOptions): ImageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate }) =>
      charged(
        budget,
        doGenerate,
        ({ usage }) =>
          usage?.totalTokens ??
          (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
      ),
  };
}

/**
 * Spends the budget on the `doGenerate` calls of a speech model. Its `usage` is
 * the provider's own JSON, with no field the AI SDK names, so the calls count,
 * and `maxTokens` refuses them only once the other models of the budget spent
 * the tokens.
 */
export function speechBudgetMiddleware({
  budget,
}: BudgetOptions): SpeechModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate }) => counted(budget, doGenerate),
  };
}

/**
 * Spends the budget on the `doGenerate` calls of a transcription model. Its
 * `usage` is the provider's own JSON, so the calls count, as for a speech
 * model. The wrapped model has no `doGenerateFromUrl` and no `doStream`, as
 * each layer that wraps the call (ADR 0013).
 */
export function transcriptionBudgetMiddleware({
  budget,
}: BudgetOptions): TranscriptionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate }) => counted(budget, doGenerate),
  };
}
