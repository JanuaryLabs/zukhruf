# Every model kind has an exact cache, and a byte input is keyed by its sha256

Status: Accepted 2026-12-14 (backlog #8205, wave W4a).

Decision-makers: Ezz approved the catalog of #8205 on 2026-12-14, with its row 1 (a response cache for each model kind) and its design points: a decision key for each question only after a probe, and a byte input keyed by its sha256. The zukhruf session that built W4a chose the value encoding, the results that are not kept and the tests.

The package cached three kinds: embedding, reranking and language ([ADR 0008](./0008-one-store-of-bytes-serves-every-middleware-and-the-key-is-the-sha256-of-the-kind-the-format-the-model-and-the-input.md)). A decision, an image, a speech or a transcription call costs a model call each time a host runs it again: context-compiler keeps a decision table of its own (#8136), and elt reads an audio file again at each refresh (survey D #17). LiteLLM caches the call type `transcription`; no leader caches decisions, images or speech.

The input of three of these kinds holds bytes: the audio of a transcription, the input images and the mask of an image call, and a file part of a decision state. The key was the sha256 of the canonical JSON of its array, and `JSON.stringify` writes a `Uint8Array` as an object of its indexes, `{"0":82,"1":73,…}`: the text that the key hashes was several times the size of the file. It writes an `ArrayBuffer` as `{}`, so two different buffers had one key, and a `Buffer` as `{"type":"Buffer","data":[…]}`, so equal bytes in a `Buffer` and a `Uint8Array` had two keys. `@ai-sdk/provider` 4.0.40 also types each of these fields as `Uint8Array | string`, where the string is the base64 of the bytes (`TranscriptionModelV4CallOptions.audio`, `ImageModelV4File.data`, `SharedV4FileDataData.data`).

## Decision

- `decisionCacheMiddleware`, `imageCacheMiddleware`, `speechCacheMiddleware` and `transcriptionCacheMiddleware` each take `{ store: ModelCacheStore }`, the store of ADR 0008. Their kinds are `decision`, `image`, `speech` and `transcription`, each at format 1.
- Each keeps one result for each call. The input of the key is the call params without `abortSignal` and `headers`, as the language cache keys them ([ADR 0011](./0011-the-language-model-cache-keys-the-params-without-the-signal-and-the-headers-and-keeps-only-a-finished-stream.md)). A hit returns the stored result and calls no model and no middleware between the cache and the model.
- **A byte value is keyed by its digest.** `canonicalJson` writes a typed array, a `DataView`, a `Buffer` or an `ArrayBuffer` (and a `SharedArrayBuffer`) as `{"sha256": <hex>}`, the sha256 of its bytes, at any depth. It reads the value from its holder in the replacer of `JSON.stringify`, because a `Buffer`'s `toJSON` runs before the replacer. The hash is `hash` of `node:crypto`.
- **A base64 field is keyed by its bytes.** The audio, each input image and the mask, and the `data` of a file part of a decision state are decoded with `convertBase64ToUint8Array` of `@ai-sdk/provider-utils` before the key is made, so a base64 string and a `Uint8Array` of the same file give one key. A URL or a provider reference stays as it is.
- **The decision key is one for each call**: the state, every question and the options. A key for each question would let a call reuse the answers of other calls question by question, as the rerank cache does for documents ([ADR 0010](./0010-the-rerank-cache-keeps-one-score-for-each-query-and-document-and-serves-pointwise-rerankers-only.md)). That is correct only if the answer to one question does not depend on the other questions of the call, and no probe has shown it: no decision model could run when W4a was built (no local model was installed or running, and no live or paid call was allowed). Proof status: unproven, so the per-call key stays.
- **The value** is `v8.serialize` of the result, without `request` for speech and transcription (it holds the whole request, which the key covers), as for a language answer (ADR 0011). It keeps a `Uint8Array` (an image, the audio) byte for byte and as a `Uint8Array`, a `Date` (`response.timestamp`) and an `undefined` field.
- **What is not kept** follows the language cache, which keeps no stream that failed: a result that the call function of `ai` reads as a failure is not written, so the next equal call asks the model again. A decision with a refusal answer (`experimental_decide` throws `Experimental_DecisionRefusalError`), an image result with no image (`generateImage` retries it, or throws `NoImageGeneratedError`; a kept empty result would answer each retry), and a speech result with no audio (`generateSpeech` throws `NoSpeechGeneratedError`). A call that throws writes nothing. A result with warnings is kept, as the other caches keep it.
- **One flow** serves every cache with one key for each call: `throughCache` of `src/through-cache.ts` reads the key, decodes a hit, and on a miss calls the model and writes what `kept` gives, for the decision, image, speech and transcription caches and the generate path of the language cache.

## Considered Options

- **A key for each decision question.** It would serve a host that asks the same question again with others, but gives a wrong answer for a model whose answer to one question reads the others (one prompt with every question). It waits for a probe of a real decision model, by the method of ADR 0010.
- **The digest only in the keys of the new kinds.** The language and decision keys would keep the index objects of their bytes, and an `ArrayBuffer` would still key as `{}`.
- **The base64 string in the key as text.** A base64 file and the same file as bytes would be two keys; the decode costs a pass over the bytes, which the provider makes too.
- **JSON for the value.** It gives a string where the model gave a `Date`, and an object of indexes where it gave an image (ADR 0011).

## Consequences

- A host keeps the decisions, images, audio and transcripts of its models in the one `model_cache` table.
- A language call whose prompt holds a file as bytes (a `Uint8Array` file part) has a new key, so its stored answer is a miss once, never a wrong answer; ADR 0008 has the status paragraph. Every input with no bytes keeps its key: `src/key.test.ts` pins seven keys of embedding, rerank, generate and stream calls to the keys of the commit before this one.
- A hit gives the `usage` of the first call, as a language hit does (ADR 0004), so a budget middleware outside the cache charges a hit.
- An image or an audio from the store has the form that the model gave: a `Uint8Array` stays one, and base64 text stays text.

## Confirmation

- `src/model-kind-cache.test.ts`, for each kind through `experimental_decide`, `generateImage`, `generateSpeech` and `transcribe` of `ai` 7.1.3 with the mock models of `ai/test`: a second equal call hits and the model runs once, equal bytes in another array included; another text, option or byte input (one byte changed) misses; a hit over the memory store and over the SQLite store gives the result without `request`, byte for byte, with its `Date` and its `undefined` fields; the base64 text of the audio hits the entry of its bytes; a refusal, an empty image result, an empty audio and a failed call are not kept.
- `src/key.test.ts`: seven keys of inputs with no bytes are the keys of 59ec4877; a byte input's key is the sha256 of `["transcription",1,"p","t",{"audio":{"sha256":"<hex>"},"mediaType":"audio/wav"}]`.
- Each claim was proven by a mutant that the tests caught (write-test `mutate.mjs`, 2026-12-14).
