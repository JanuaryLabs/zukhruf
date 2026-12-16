# An instruction middleware puts its system messages first in every language call

Status: Accepted 2026-12-16 (backlog #8571).

Decision-makers: Ezz gave his go on the API below on 2026-12-16. He ruled on 2026-12-14 that every domain-free decorator of an AI SDK model belongs in this package whatever its count (ADR 0007). A remove-code pass ran first, at his ask: it found that neither `ai`, the OpenAI provider nor the Anthropic provider puts a system message first in every call (the Anthropic provider factory has no system-prompt option, and `wrapProvider` takes only middlewares), and that no export of this package can be widened to do it (`jsonInstructionMiddleware` fires only on a JSON call, and the other instruction middlewares serve an embedding and a reranking model). Its verdict: add `instructionMiddleware` as the language-model member of the Instruction family.

deepagents writes inline a middleware that puts a system message before every message of each call (`packages/agent/src/providers/claude/provider.ts:23`): Claude's subscription (OAuth) endpoint needs Claude Agent SDK's identity as the first system block. The same middleware is written by hand in mastra (`mastracode/sdk/src/providers/claude-max.ts`), mastra-code-ui, neovate-code (`prependSystemMessageMiddleware`), AIaW and evlog's playground (grep.app, 2026-12-16).

The AI SDK does not do it. `defaultInstructionsMiddleware` of `ai` 7.1.5 returns the params as they are when the call has a system message (`dist/index.js:14008`; 7.1.7 has the same line), so a caller's own instructions keep the identity out (probed: a call with a system message reached the model with only the caller's message). LangChain's `dynamicSystemPromptMiddleware` appends the prompt after the agent's system message (`request.systemMessage.concat(systemPrompt)`), so it does not put it first.

## Decision

- `instructionMiddleware({ instructions })` gives a `LanguageModelV4Middleware` whose `transformParams` puts the instructions, as system messages, before every message of each call, generate and stream. The caller's system messages stay, after them.
- `instructions` takes what `defaultInstructionsMiddleware` takes, with the empty list removed: a string, one system message with its `providerOptions`, or a list of at least one system message (`readonly [SystemMessage, ...SystemMessage[]]`). A middleware with no message has no effect, so its type does not allow one.
- The name follows the package: a language-model middleware has no prefix (`cacheMiddleware`, `timeoutMiddleware`), and an instruction middleware applies to every call (`embeddingInstructionMiddleware`, ADR 0014), unlike the AI SDK's "default" instructions.
- The middleware throws nothing. A cache after it keys the instructed prompt.

## Considered Options

- **`defaultInstructionsMiddleware` of `ai`.** It skips a call that has a system message, the case that deepagents has to serve.
- **An option on a "default" middleware, such as `{ always: true }`.** A flag that changes "when the call has none" to "always" puts two concepts in one type, and the AI SDK owns the default one.
- **One general "force params" middleware for both #8571 and #8572.** The prompt is a list that the call builds: a merge replaces an array whole, so a merge that wins over the caller would drop the caller's messages, and a merge the caller wins would drop the instructions. Putting messages first is its own operation, as the AI SDK keeps `defaultInstructionsMiddleware` apart from `defaultSettingsMiddleware`.
- **A position option (first, last, after the caller's system).** LangChain appends; deepagents and the five hand-written copies above all put it first. No consumer asks for another position.
- **Merge into the caller's first system message.** @ai-sdk/anthropic 4.0.114 sends each system message as its own block of `system`, in order (probed), so a separate first message already gives the first block, and the caller's text and provider options stay untouched.

## Consequences

- deepagents' Claude provider replaces its inline middleware with `instructionMiddleware({ instructions: "You are a Claude agent, built on Anthropic's Claude Agent SDK." })` and depends on `@zukhruf/model-middleware` (it has no dependency on it today).
- A call reaches the model with one system message more than the caller sent.
- `src/instruction.test.ts` checks it through `generateText` and `streamText` of `ai` on `MockLanguageModelV4`: the instructions come before the caller's system message, a list keeps its order and its provider options, and an empty list does not compile.
