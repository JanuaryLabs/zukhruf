# Classification reads the bytes, and stores never declare a format

Superseded in part on 2026-12-17 (#8876) for the GGUF errors, the kinds of file read and the AppleDouble guard. Every error that `@huggingface/gguf` throws with no errno `code` (its plain `Error`s, and the `RangeError` of a header above 50 MB) is `gguf-unparsed` with the library's message, or with the package's own `general.architecture is missing from the header`; no message prefix is matched. Only a regular file is opened: a FIFO, a socket or a device is no model. The `._` guard holds for every rule that reads only the name, Core ML as well as ONNX external data. `EDEADLK` joins `EACCES` and `EPERM` as `file-unreadable` ([README, Departure 15](../../README.md#departures-from-8876)). Amended in unit 3: `EDEADLK` is matched by its errno number, since libuv gives it no `code`; and on macOS a regular file with no blocks and a size above 0 (a dataless File Provider file) is not read, so the read of its head does not download it: it is `file-unreadable` with the code `EDEADLK` ([README, Departure 19](../../README.md#departures-from-8876)).

Status: Accepted 2026-12-17 by Ezz (backlog #8876).

Decision-makers: the zukhruf session 1b97a075. The house-rules audit of 2026-12-17 (#8876, R1, R3, R12) removed the classifier parameter and set the result type.

The two copies disagree (#8876, LEDGER). agent-plugin `apps/personal/cli/models` reads the first 16 bytes of each file (`formats/registry.ts:46`). `SpeechModels` trusts the `.gguf` or `.bin` extension, then the GGUF parser, and catches the parser's "not a valid gguf file" message (`speech-models.ts:87`). A Hugging Face blob has no extension, and a `.bin` file can be anything.

## Decision

- The inventory classifies each file identity once, after the merge. A discoverer gives paths and roles, never a format.
- It reads the first 16 bytes and matches the formats of today's `formats/`: `gguf` (`GGUF`), `ggml` (`lmgg`, `fmgg`, `tjgg`), `safetensors`, `onnx`, `pytorch`, `tflite`, `keras`, `coreml`; and, since #9930, `litertlm` (`LITERTLM`, [LiteRT-LM's own reader](https://github.com/google-ai-edge/LiteRT-LM/blob/main/schema/core/litertlm_read.cc)). Two formats have no magic, so their own naming rule decides: Core ML (`.mlmodel`, `.mlmodelc`, `.mlpackage`) and ONNX external data (`.onnx_data`, `.onnx.data`).
- For `gguf` it reads the header with `@huggingface/gguf` (0.4.6): `general.architecture` and `general.file_type`.
- The result is a union by `format`: only `gguf` has `architecture` and `quantization`.
- A part whose bytes match no format leaves its `Stored`. A `Stored` with no `model` part left is no model (a dataset repo, a tokenizer-only folder).
- A read that fails with `EACCES` or `EPERM` is `file-unreadable { path, code }`. A GGUF header that `@huggingface/gguf` cannot parse is `gguf-unparsed { path, message }` (a download in progress, `speech-models.ts:83-86`).
- The classifier is internal: `ModelInventory` takes no classifier parameter.

## Considered Options

- **The store declares the format.** The Hugging Face cache and a walk do not know it, and the two copies disagree today.
- **A `Classifier` constructor parameter.** One implementation exists; a parameter is an option for later (#8876, R1).
- **npm `file-type` 22.3.0.** It has no GGUF signature (grep of its source, #8876, R12).
- **A string sentinel for an unreadable file.** The errno is the fact (#8876, R3).

## Consequences

- elt's speech filter reads `architecture` of a `model` part, or `format === 'ggml'` (whisper.cpp's legacy files, today's `lmgg` test, `speech-model.ts:131-136`).
- `@huggingface/gguf` gives a plain `Error` with no code for a bad header, so the inventory matches its message prefix, as elt does today. A change of that message turns the problem into a throw; the test of `gguf-unparsed` pins it.

## Confirmation

- GGUF spec: magic `GGUF`, then version and metadata; `general.architecture` is required, `general.file_type` is optional (ggml `docs/gguf.md`).
- `@huggingface/gguf` 0.4.6 and `@huggingface/hub` 2.18.1 are the latest (npm view, 2026-12-17, #8876 R10).
- Tests to write: a `.bin` that starts with `GGUF` is `gguf`; a `.gguf` of random bytes is no model; a truncated GGUF gives `gguf-unparsed`; a file of mode `000` gives `file-unreadable` with `EACCES`.
