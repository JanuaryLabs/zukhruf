import type { Format } from './inventory.ts';

interface Signature {
  readonly format: Format;
  /** `head` is the first 16 bytes (fewer for a shorter file, none for a folder); `name` is the file name. */
  matches(head: Uint8Array, name: string): boolean;
}

/** Whether `head` holds `expected` at `offset`; a string is compared as Latin-1 bytes. */
function holds(
  head: Uint8Array,
  offset: number,
  expected: string | readonly number[],
): boolean {
  const bytes =
    typeof expected === 'string'
      ? Array.from(expected, (character) => character.charCodeAt(0))
      : expected;
  return (
    head.length >= offset + bytes.length &&
    bytes.every((byte, index) => head[offset + index] === byte)
  );
}

/**
 * Whether a file with no magic is named with one of `suffixes`. A `._` name is
 * the AppleDouble file that macOS writes beside a copy on a foreign volume, so
 * it is never a model.
 */
function named(name: string, suffixes: readonly string[]): boolean {
  return (
    !name.startsWith('._') && suffixes.some((suffix) => name.endsWith(suffix))
  );
}

const zipMagic = 'PK\u0003\u0004';

/** The legacy llama.cpp magics `ggml`, `ggmf` and `ggjt`, written as little-endian u32 values. */
const ggmlMagics = ['lmgg', 'fmgg', 'tjgg'];

const largestSafetensorsHeader = 100 * 1024 * 1024;

const onnxExternalDataSuffixes = ['.onnx_data', '.onnx.data'];

/** A legacy torch.save file starts with the pickle PROTO opcode and protocol 2 to 5. */
const pickleProtocols = [2, 3, 4, 5];

const pytorchNames = ['.pt', '.pth', '.ckpt', '.bin'];

const hdf5Signature = '\u0089HDF\r\n\u001A\n';

/** A Core ML model is a protobuf with no magic, or a folder; the name decides. */
const coremlNames = ['.mlmodel', '.mlmodelc', '.mlpackage'];

const signatures: readonly Signature[] = [
  { format: 'gguf', matches: (head) => holds(head, 0, 'GGUF') },
  {
    format: 'ggml',
    matches: (head) => ggmlMagics.some((magic) => holds(head, 0, magic)),
  },
  {
    // A u64le length of the JSON header, then the header itself.
    format: 'safetensors',
    matches: (head) => {
      if (head.length < 9) return false;
      const length = new DataView(
        head.buffer,
        head.byteOffset,
        head.byteLength,
      ).getBigUint64(0, true);
      return (
        length >= 8n && length < largestSafetensorsHeader && holds(head, 8, '{')
      );
    },
  },
  {
    // An ONNX file is a protobuf ModelProto whose first field is ir_version
    // (tag 0x08). An ORT file is a FlatBuffer with the file identifier `ORTM`
    // at offset 4. External data holds raw tensors with no header, so only its
    // name tells it.
    format: 'onnx',
    matches: (head, name) =>
      (name.endsWith('.onnx') && holds(head, 0, [0x08])) ||
      (name.endsWith('.ort') &&
        (holds(head, 0, [0x08]) || holds(head, 4, 'ORTM'))) ||
      named(name, onnxExternalDataSuffixes),
  },
  {
    format: 'pytorch',
    matches: (head, name) =>
      pytorchNames.some((extension) => name.endsWith(extension)) &&
      (holds(head, 0, zipMagic) ||
        pickleProtocols.some((protocol) => holds(head, 0, [0x80, protocol]))),
  },
  { format: 'tflite', matches: (head) => holds(head, 4, 'TFL3') },
  { format: 'litertlm', matches: (head) => holds(head, 0, 'LITERTLM') },
  {
    // An HDF5 file (Keras 2 `.h5`), or the zip of a Keras 3 `.keras` file.
    format: 'keras',
    matches: (head, name) =>
      holds(head, 0, hdf5Signature) ||
      (name.endsWith('.keras') && holds(head, 0, zipMagic)),
  },
  {
    format: 'coreml',
    matches: (_head, name) => named(name, coremlNames),
  },
];

/** The format whose magic bytes, or for the formats with none whose name, `head` and `name` match. */
export function sniff(head: Uint8Array, name: string): Format | undefined {
  return signatures.find((signature) => signature.matches(head, name))?.format;
}
