import { basename } from 'node:path';

import type { Part, Role, Stored } from './finding.ts';

const shard = /-\d{5}-of-\d{5}$/;

/** A whisper.cpp model, as `ggerganov/whisper.cpp` names each size: `ggml-base.bin`, `ggml-large-v3.bin`. */
const whisperCpp = /^ggml-.+\.bin$/i;

/** The quantization at the end of a GGUF file's stem, as llama.cpp and Llama.app name it (`Q4_K_M`, `BF16`). */
const quantization =
  /(?:^|[-_.])((?:UD-)?(?:I?Q\d(?:_[A-Z\d]+)*|TQ\d_\d|BF16|F16|F32|FP16|FP32|MXFP4(?:_MOE)?))$/i;

/** The GGUFs that join a quantization, by the start of their name (glossary, "Role"). */
const companions: ReadonlyArray<readonly [RegExp, Role]> = [
  [/^mmproj/i, 'projector'],
  [/^tokenizer-/i, 'tokenizer'],
  [/^vocoder-/i, 'vocoder'],
];

/**
 * The models of one repo's files, as today's `layouts/hf-hub.ts` groups a
 * repo (ADR 0006): a model `<id>:<QUANT>` per GGUF quantization, with the
 * `mmproj-`, `tokenizer-` and `vocoder-` GGUFs joined to the first, a model
 * `<id>:<size>` per whisper.cpp file `ggml-<size>.bin`, and one model `<id>`
 * of the other files. A Hugging Face revision and an LM Studio
 * `<publisher>/<repo>/` folder hold the same files.
 */
export function quantizations(
  source: string,
  id: string,
  files: readonly string[],
): Stored[] {
  const gguf = files.filter((path) => /\.gguf$/i.test(path));
  const ggml = files.filter((path) => whisperCpp.test(basename(path)));
  const others = files.filter(
    (path) => !gguf.includes(path) && !ggml.includes(path),
  );
  const companionRole = (path: string): Role =>
    companions.find(([pattern]) => pattern.test(basename(path)))?.[1] ??
    'model';
  const joining = gguf.filter((path) => companionRole(path) !== 'model');
  const weights = gguf.filter((path) => companionRole(path) === 'model');
  // A repo of companions alone keeps them as its models.
  const grouped = weights.length > 0 ? weights : joining;
  const byQuantization = new Map<string, string[]>();
  for (const path of grouped) {
    const stem = basename(path)
      .replace(/\.gguf$/i, '')
      .replace(shard, '');
    const key = (quantization.exec(stem)?.[1] ?? stem).toUpperCase();
    byQuantization.set(key, [...(byQuantization.get(key) ?? []), path]);
  }
  const models = [...byQuantization]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, paths], index) =>
      stored(source, `${id}:${key}`, [
        ...paths.map((path): Part => ({ path, role: 'model' })),
        ...(index === 0 && weights.length > 0
          ? joining.map((path): Part => ({ path, role: companionRole(path) }))
          : []),
      ]),
    );
  for (const path of ggml)
    models.push(
      stored(source, `${id}:${basename(path).slice(5, -4)}`, [
        { path, role: 'model' },
      ]),
    );
  if (others.length > 0)
    models.push(
      stored(
        source,
        id,
        others.map((path): Part => ({ path, role: 'model' })),
      ),
    );
  return models.filter((model) => model !== undefined);
}

function stored(
  source: string,
  id: string,
  parts: readonly Part[],
): Stored | undefined {
  const [first, ...rest] = parts;
  if (first === undefined) return undefined;
  return {
    kind: 'stored',
    source,
    id,
    claim: 'owner',
    parts: [first, ...rest],
  };
}
