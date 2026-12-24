# An override settings middleware merges the call under its settings

Amended on 2026-12-25 (#10138): the type `AtLeastOne` of this ADR is exported as `OverrideSettings`.

Status: Accepted 2026-12-16 (backlog #8572).

Decision-makers: Ezz gave his go on the API below on 2026-12-16. He ruled on 2026-12-14 that every domain-free decorator of an AI SDK model belongs in this package whatever its count, each concern for each model kind (ADR 0007). A remove-code pass ran first, at his ask: it found that neither `ai`, the OpenAI provider nor the Anthropic provider sets a setting over the caller (`createOpenAI` has no `store` option, and the responses model reads `providerOptions.openai.store` while it encodes the history, so a `fetch` hook is too late), and that no export of this package can be widened to do it (a precedence flag on the six `default…SettingsMiddleware` would not reach the language model, whose default the AI SDK owns). Its verdict: add the eight override middlewares.

deepagents writes inline a middleware that sets `providerOptions.openai.store` to `false` over the caller's value (`packages/agent/src/providers/codex/provider.ts:20`): the Codex endpoint of a ChatGPT subscription cannot use the server-side references that `store: true` makes the OpenAI provider send. Six other repos write the same middleware by hand, each over the caller (grep.app, 2026-12-16): dyad (`codex_subscription_provider.ts`), mastra (`openai-codex.ts`), rowboat (`codexStoreMiddleware`, with a test "overrides a caller-supplied store=true"), stagewise, open-harness and archestra (GitHub Copilot).

The AI SDK does not do it. `defaultSettingsMiddleware` of `ai` 7.1.5 returns `mergeObjects(settings, params)` (`dist/index.js:14025`), so the caller wins: a call with `store: true` reached the model with `store: true` (probed). `ai` 7.1.7 adds no middleware. Microsoft.Extensions.AI has the concept: `ConfigureOptionsChatClient` clones the caller's options, or makes new ones, and runs the host's callback on them, so the host's values win.

## Decision

- Each model type gets an override middleware beside its default one, with the same settings: `overrideSettingsMiddleware` (language), `overrideEmbeddingSettingsMiddleware`, `overrideRerankingSettingsMiddleware`, `overrideDecisionSettingsMiddleware`, `overrideExtractionSettingsMiddleware`, `overrideImageSettingsMiddleware`, `overrideSpeechSettingsMiddleware` and `overrideTranscriptionSettingsMiddleware`.
- Each returns `mergeObjects(params, settings)`: the merge of ADR 0013 with its sides swapped. A setting of the middleware wins; a setting it leaves out keeps the caller's; two plain objects merge at every depth, so the caller's other provider options stay (probed: `{ openai: { store: true, reasoningEffort: 'high' } }` became `{ openai: { store: false, reasoningEffort: 'high' } }`; a caller's `anthropic` options stayed beside the new `openai` key).
- `settings` takes at least one setting. An empty override has no effect, so its type does not allow one (the union of ADR 0014's request split).
- An override cannot remove a setting. Under `exactOptionalPropertyTypes` an `undefined` value does not compile; without it, `undefined` keeps the caller's value, as the merge skips it (probed: `maxOutputTokens: undefined` over a caller's `99` gave `99`).
- `merge-objects.ts` gets a sibling, `overrideObjects(params, settings)`, for the swapped sides, as `mergeObjects` infers its `Params` from its second argument; both run the same rules of the copy. The type `AtLeastOne` there gives each override its settings type. The package still has no runtime dependency on `ai` at the root.
- The middleware throws nothing.
- The name takes the AI SDK's word for a middleware value that replaces the model's own (`overrideProvider`, `overrideModelId`, `overrideMaxEmbeddingsPerCall`), and the shape of the default middlewares (`default<Kind>SettingsMiddleware`).

## Considered Options

- **`defaultSettingsMiddleware` of `ai`.** The caller wins.
- **A flag on the default middlewares, such as `{ precedence: 'middleware' }`.** One type for two opposite merges; the AI SDK owns the language and embedding defaults, so a flag could reach only six of the eight.
- **A callback, as `ConfigureOptions` of Microsoft.Extensions.AI.** It is `transformParams` under another name: a host can write it in three lines, and it says nothing a reader can check, as a settings object does.
- **One general "force params" middleware that also prepends a system message (#8571).** A merge replaces the prompt array whole; putting messages first is its own operation (ADR 0028).
- **Only the language model.** The concept is the same for every model type the package gives defaults to (ADR 0013), and a domain concept does not wait for a consumer.
- **A remove list (`unset: ['maxOutputTokens']`), as stagewise sets `maxOutputTokens: undefined` and mastra deletes `topP`.** No consumer of ours asks for it; it stays open.

## Consequences

- deepagents' Codex provider replaces its inline `transformParams` with `overrideSettingsMiddleware({ settings: { providerOptions: { openai: { store: false } } } })`, and its `wrapGenerate` with `generateFromStreamMiddleware()` (deepagents #8244).
- A host that sets a setting on its calls and wraps a model with an override of it loses its value with no warning.
- `src/default-settings.test.ts` checks each of the eight through the AI SDK's call function of its model type on a mock model, one row each: the override wins over the call's setting, the call keeps a setting that the override leaves out, and the provider options merge at every depth. Empty settings do not compile.
