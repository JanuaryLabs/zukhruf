# Recipe: Read parquet rows at a Hub commit

**Use case.** offers-evals evaluates structured output on `interfaze-ai/sob`, a Hub dataset of parquet files. The datasets-server `/rows` API takes no revision, so a run through it reads the latest rows, and every remote read names a commit (Ezz, 2026-12-11); since offers-evals 6a42b9b (#7889) its SOB eval reads the parquet files at a commit, as this recipe does. A parquet reader reads a file by ranges of bytes, so a source that gives the whole file as one string does not fit it.

**What you need.** `HfFileSystem` of `@zukhruf/fs/hugging-face`, hyparquet, and the commit of the dataset (`sha` of `https://huggingface.co/api/datasets/interfaze-ai/sob`).

## The steps

1. Make an `HfFileSystem` of the dataset at its commit.
2. Open the parquet file. The handle is a `FileHandle` of `node:fs/promises`.
3. Give hyparquet an `AsyncBuffer` that reads ranges of the handle.

## The program

The program reads the footer of the test file of SOB and prints its size, its row count and its columns.

```ts title="read-sob.ts"
import { getHFHubCachePath } from '@huggingface/hub';
import { type AsyncBuffer, parquetMetadataAsync } from 'hyparquet';

import { HfFileSystem } from '@zukhruf/fs/hugging-face';

const sob = new HfFileSystem({
  repo: { type: 'dataset', name: 'interfaze-ai/sob' },
  revision: 'c118e38abdef6a8e1beba183405c70b28ff7d5a8',
  cacheDir: getHFHubCachePath(),
});

await using file = await sob.open('data/test-00000-of-00001.parquet');
const { size } = await file.stat();
const parquet: AsyncBuffer = {
  byteLength: size,
  async slice(start, end = size) {
    const bytes = new Uint8Array(end - start);
    await file.read(bytes, 0, bytes.length, start);
    return bytes.buffer;
  },
};

const metadata = await parquetMetadataAsync(parquet);
console.log(`${size} bytes, ${metadata.num_rows} rows`);
console.log(
  metadata.schema
    .slice(1)
    .map((column) => column.name)
    .join(', '),
);
```

Output (a run of 2026-12-11 with @huggingface/hub 2.18.1 and hyparquet 1.33.2):

```
19713752 bytes, 5000 rows
record_id, question_type, question_difficulty, schema_complexity, source_id, source_dataset, source_answer, pipeline_version, context, question, json_schema, candidate_response, ground_truth, validated_output
```

## Why it works

`sob.open` downloads the file at the commit into the cache, once, and opens it for reading. hyparquet reads the footer of a parquet file first and then only the ranges that it needs. The `FileHandle` reads each range at its position, so the program does not hold the whole file in memory. `await using` closes the handle at the end of the scope ([ADR 0012](../adr/0012-a-file-system-opens-a-file-by-its-name-and-gives-nodes-filehandle-as-gos-fs-fs-opens-an-fs-file.md)).

## Things to know

- **The datasets-server is not a file system here.** Its `/rows` API takes no revision ([ADR 0014](../adr/0014-a-hugging-face-file-system-reads-only-at-a-commit-through-the-cache-folder-that-the-caller-gives.md)).
- **The `AsyncBuffer` is a few lines of the host.** hyparquet's own `asyncBufferFromFile` takes a path; a file system gives a handle, so a path into the cache never reaches the host.
- **`num_rows` is a `bigint`.** A template string prints it without the `n`.
