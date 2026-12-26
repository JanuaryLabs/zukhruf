import { GGMLFileQuantizationType, gguf } from '@huggingface/gguf';

export type GgufHeader =
  | {
      readonly kind: 'parsed';
      readonly architecture: string;
      readonly quantization: string | undefined;
      readonly name: string | undefined;
    }
  | { readonly kind: 'unparsed'; readonly message: string };

/**
 * `general.architecture`, the name of `general.file_type` and `general.name` of the GGUF at
 * `path`. A truncated header parses with no metadata at all, so a header
 * without the required architecture is unparsed too.
 */
export async function ggufHeader(path: string): Promise<GgufHeader> {
  let metadata;
  try {
    ({ metadata } = await gguf(path, { allowLocalFile: true }));
  } catch (error) {
    // @huggingface/gguf 0.4.6 refuses a header with a plain Error or, past
    // 50 MB of header, a RangeError, none with a code; only the read of the
    // file gives an errno, which the caller judges.
    if (Error.isError(error) && !('code' in error)) {
      return { kind: 'unparsed', message: error.message };
    }
    throw error;
  }
  const architecture = metadata['general.architecture'];
  if (typeof architecture !== 'string') {
    return {
      kind: 'unparsed',
      message: 'general.architecture is missing from the header',
    };
  }
  const fileType = metadata['general.file_type'];
  const name = metadata['general.name'];
  return {
    kind: 'parsed',
    architecture,
    name: typeof name === 'string' ? name : undefined,
    quantization:
      typeof fileType === 'number'
        ? GGMLFileQuantizationType[fileType]
        : undefined,
  };
}
