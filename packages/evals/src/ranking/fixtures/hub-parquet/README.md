# Parquet files of the Hugging Face Hub

Two files of the dataset repository `mteb/MSMARCO_test_top_250_only_w_correct-v2` at the commit `94fbe7a44c4b2b6a4f663879aa34edb76aca0b8d`, as `hf download` of huggingface_hub downloads them. pyarrow wrote both (`created_by` in the footer: `parquet-cpp-arrow version 16.1.0`), with the codec SNAPPY. `hf-dataset-layout-files.test.ts` reads them through `HfDatasetLayout`.

| File                                  | Bytes  | SHA-256 (the LFS oid)                                              | Rows  | Row groups      | Columns                                              |
| ------------------------------------- | ------ | ------------------------------------------------------------------ | ----- | --------------- | ---------------------------------------------------- |
| `queries/test-00000-of-00001.parquet` | 3,015  | `96216cb92d8bfa1d5423a34289a824823b9a9c87b57db3f1dd83b3fc2e2e7afa` | 43    | 1               | `_id`, `text` (strings)                              |
| `data/test-00000-of-00001.parquet`    | 81,908 | `481fdedca8ce2ba1600fa1fe3502da2ad3237c4b7c5ea53a4c690b4a0eb6f401` | 9,260 | 10 (9 of 1,000) | `query-id`, `corpus-id` (strings), `score` (`INT64`) |

The corpus file of the same commit, `corpus/test-00000-of-00001.parquet`, is 1,839,234 bytes, too large to keep here.
