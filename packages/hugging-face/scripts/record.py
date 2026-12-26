# Records what the Python libraries of Hugging Face do, as the goldens of
# @zukhruf/hugging-face. Run it from the root of the repository:
# uv run --no-project --with datasets==5.2.0 --with huggingface_hub==2.8.0 --with fsspec==2026.9.0 python -I packages/hugging-face/scripts/record.py
#
# It reads each folder of src/testing/cases and writes two files:
# - src/testing/datasets-5.2.0.json. "cases" holds, for each folder, the
#   configs in their order, each with its splits or its error, and the default
#   config (null when the card gives none, and with no config in the card); or
#   the error that hides every config, since load_dataset_builder looks for the
#   format in the first config before it gives any. The splits are
#   builder.config.data_files, with paths relative to the folder.
#   "divergences" holds each case where the package must not give what datasets
#   gives: both answers, the package's in the terms of its own types, and why.
#   "written" holds the text of a card that huggingface_hub writes, for a card
#   as it was read, or after datasets merged configs into it as push_to_hub does.
# - src/testing/glob-translate.json: for each pattern, whether
#   fsspec.utils.glob_translate matches each path, or "raises".
# In a message, <root> is the case folder, and the list of every extension that
# datasets knows is cut.
# The data files are empty: load_dataset_builder does not open them. Only
# dataset_infos.json holds {}, since datasets parses it.
# Never edit the two files by hand: run this script again.
import json
import os
import re
import tempfile
from pathlib import Path

HOME = tempfile.TemporaryDirectory()
# Read when the libraries are imported.
os.environ.update(
    HF_HOME=HOME.name,
    HF_HUB_OFFLINE="1",
    HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
    HF_HUB_DISABLE_TELEMETRY="1",
)

import datasets
import fsspec
import huggingface_hub
from datasets import data_files, load_dataset_builder
from datasets.load import dataset_module_factory
from datasets.utils.metadata import MetadataConfigs
from fsspec.utils import glob_translate
from huggingface_hub import DatasetCard

VERSIONS = {"datasets": "5.2.0", "huggingface_hub": "2.8.0", "fsspec": "2026.9.0"}
INSTALLED = {each.__name__: each.__version__ for each in (datasets, huggingface_hub, fsspec)}
assert INSTALLED == VERSIONS, INSTALLED

datasets.logging.set_verbosity_error()
huggingface_hub.logging.set_verbosity_error()

TESTING = Path(__file__).resolve().parent.parent / "src" / "testing"

# The rule of datasets that each case shows: 1 the front matter, 2 the configs,
# 3 the default config, 4 the forms of data_files, 5 data_dir and the paths,
# 6 the search of a config with no data_files, 7 folders are no configs,
# 8 globs and the names they skip, 9 the order of the files, 10 a pattern with
# no file, 11 data files and formats, 12 a file that no pattern matches.
RULES = {
    1: """
        readme-absent front-matter-absent front-matter-after-a-blank-line front-matter-with-crlf
        front-matter-of-two-adjacent-lines front-matter-of-two-adjacent-lines-before-a-rule
        front-matter-of-one-blank-line front-matter-of-broken-yaml front-matter-with-an-alias-of-no-anchor
        front-matter-with-a-key-twice standalone-yaml-replaces-configs standalone-yaml-without-a-readme
        front-matter-between-cr-lines front-matter-with-cr-inside front-matter-with-spaces-at-its-end
        front-matter-closed-by-a-longer-line front-matter-of-a-date
    """,
    2: """
        configs-as-a-mapping configs-of-an-empty-list config-name-absent config-name-twice
        config-name-as-a-number config-name-as-true config-name-as-yes config-name-as-a-date
        config-name-with-a-slash configs-of-no-value
    """,
    3: """
        default-config-is-the-only-one default-config-by-its-name default-config-by-its-key
        default-configs-of-two default-config-of-none default-config-by-a-number default-config-of-no-value
    """,
    4: """
        data-files-as-a-string data-files-as-a-list data-files-of-splits data-files-with-a-third-key
        data-files-of-strings-and-splits data-files-of-an-empty-list
        data-files-of-an-empty-list-in-a-later-config data-files-of-no-value
        data-files-of-no-value-in-a-later-config split-twice split-with-a-dash split-with-a-dot
        split-with-an-empty-list split-with-an-empty-list-beside-a-good-one split-with-an-empty-word
    """,
    5: """
        data-dir-with-a-path data-dir-with-a-glob data-dir-with-no-data-files
        data-dir-with-a-path-in-the-first-config data-dir-with-a-slash-at-its-end
        path-from-the-current-folder path-from-the-parent-folder path-from-the-disk-root
        path-with-an-empty-part
    """,
    6: """
        search-shards-of-any-split search-shards-beside-another-file search-shards-with-a-hash
        search-shards-of-a-split-with-dots search-shards-of-a-split-with-a-dash search-split-folders
        search-split-folder-beside-a-split-file search-split-folder-in-a-split-folder
        search-split-folder-with-a-prefix search-split-folders-beside-another-folder search-split-files
        search-split-files-beside-another-file search-split-files-of-dev-and-val
        search-split-file-with-two-keywords search-split-files-in-capitals search-files-with-no-split
        search-no-data-files search-no-files search-eval-logs search-eval-log-beside-a-parquet-file
        search-harbor-task search-split-name-on-a-file-that-is-no-data search-config-with-no-keys
        search-split-folder-with-a-keyword-at-its-end search-split-files-by-a-dash-a-space-and-a-digit
        search-split-file-in-capitals-beside-a-split-file search-shards-outside-the-data-folder
        search-shards-with-two-shard-numbers
    """,
    7: "folders-are-no-configs",
    8: """
        glob-star glob-question-mark glob-question-mark-beyond-ascii
        glob-question-mark-beside-a-name-with-an-emoji glob-class glob-class-negated
        glob-class-negated-against-a-slash glob-any-depth
        glob-any-depth-below-a-folder braces-in-a-path-are-text braces-in-a-glob-are-text
        parentheses-in-a-glob-are-text glob-class-negated-with-a-caret glob-class-by-its-posix-name
        glob-with-a-backslash glob-any-depth-inside-a-part hidden-files-are-skipped hidden-file-by-its-name
        hidden-file-by-a-glob hidden-folder-by-its-name underscore-folders-are-skipped
        underscore-folder-by-its-name underscore-folder-by-a-glob ignored-names-are-skipped
        ignored-name-by-its-name folder-as-a-path folder-as-a-path-with-a-slash
        folder-of-three-dots-is-not-hidden folder-with-one-underscore-is-not-skipped
    """,
    9: """
        order-of-shards order-is-by-bytes order-is-by-bytes-beyond-ascii file-of-two-patterns
        file-of-two-splits
    """,
    10: """
        path-with-no-file glob-with-no-file glob-with-no-file-beside-a-path glob-with-no-file-beside-a-split
        glob-with-no-file-after-a-good-config path-with-no-file-after-a-good-config
        path-with-no-file-before-a-good-config
    """,
    11: """
        license-is-no-data-file markdown-is-no-data-file picture-is-no-data-file compressed-csv
        extension-in-capitals two-csv-files-beside-a-parquet-file one-csv-file-beside-a-parquet-file
        csv-config-beside-a-parquet-config csv-split-beside-a-parquet-split
    """,
    12: "undeclared-file",
}


# The answers of the package, as JSON of its types ConfigFiles and DataFilesProblem.
REFUSED_CARD = {"throws": "RefusedCardError"}


def resolved(name, **splits):
    return {"kind": "resolved", "name": name, "splits": splits}


def refused(name, kind, **fields):
    return {"kind": "refused", "name": name, "problems": [{"kind": kind, "config": name, **fields}]}


NOT_RELATIVE = (
    "A path is relative to the folder, with no empty, . or .. part (#10865), so that a card cannot name a file outside it. "
)
UNPLACED = (
    "The first pattern of the search that matches wins, and datasets drops the other data files with no message. "
    "The search is a guess, so a file that it would lose refuses the config."
)
UNSUPPORTED_FILES = "The files are of a builder whose rows are not a table file, which the package does not read as splits."
UNMATCHED_GLOB = "datasets says nothing when a glob matches no file. The package reports it, as it does a path with no file."
UNSUPPORTED_PATTERN = "The matcher of the package reads this pattern differently from fsspec, so it refuses the pattern by name. "
NO_FORMAT = "datasets reads a dataset with one builder, that of its most common extension. The package gives files and chooses no format."
TABLES_AND_TEXT = "A data file is a file of the table and text builders. "

# Each case where the package must not give what datasets gives.
DIVERGENCES = {
    "front-matter-with-a-key-twice": (
        REFUSED_CARD,
        "YAML allows a key once in a mapping. datasets keeps the last value and drops the first with no message.",
    ),
    "config-name-twice": (
        REFUSED_CARD,
        "datasets keeps the last config of the name and drops the first with no message.",
    ),
    "default-config-by-a-number": (
        REFUSED_CARD,
        "A default is true or false. datasets takes any value that Python counts as true, such as 1, for the default config.",
    ),
    "data-files-of-an-empty-list-in-a-later-config": (
        REFUSED_CARD,
        "A list of data files has at least one pattern. datasets refuses the empty list only when the first config has it.",
    ),
    "data-files-of-no-value": (
        {"configs": [resolved("x", train=["a.parquet", "b.parquet"])]},
        "A key with no value is as absent, so the search finds the files. datasets does so only in a later config, and fails in the first.",
    ),
    "split-with-an-empty-list-beside-a-good-one": (
        REFUSED_CARD,
        "A split has at least one pattern. datasets refuses the empty list only when the first config has it.",
    ),
    "data-dir-with-a-path-in-the-first-config": (
        {"configs": [resolved("x", train=["d/c.parquet"])]},
        "A defect of datasets: it looks for the format of the first config with no data_dir. A later config gives the file.",
    ),
    "path-from-the-current-folder": (REFUSED_CARD, NOT_RELATIVE + "datasets reads it."),
    "path-from-the-parent-folder": (REFUSED_CARD, NOT_RELATIVE + "datasets reads it."),
    "path-from-the-disk-root": (
        REFUSED_CARD,
        NOT_RELATIVE + "datasets refuses it here only because the disk has no such file.",
    ),
    "path-with-an-empty-part": (REFUSED_CARD, NOT_RELATIVE + "datasets reads it."),
    "search-shards-beside-another-file": (
        {"configs": [refused("default", "unplaced-files", files=["extra.parquet"])]},
        UNPLACED,
    ),
    "search-split-folder-beside-a-split-file": (
        {"configs": [refused("default", "unplaced-files", files=["test.parquet"])]},
        UNPLACED,
    ),
    "search-split-folders-beside-another-folder": (
        {"configs": [refused("default", "unplaced-files", files=["c1/prompt/0000.parquet"])]},
        UNPLACED,
    ),
    "search-split-files-beside-another-file": (
        {"configs": [refused("default", "unplaced-files", files=["other.parquet"])]},
        UNPLACED,
    ),
    "search-split-file-in-capitals-beside-a-split-file": (
        {"configs": [refused("default", "unplaced-files", files=["Train.parquet"])]},
        UNPLACED + " The case of a keyword matters in both searches.",
    ),
    "search-eval-logs": (
        {"configs": [refused("default", "unsupported-files", files=["run.eval"])]},
        UNSUPPORTED_FILES,
    ),
    "search-eval-log-beside-a-parquet-file": (
        {
            "configs": [
                {
                    "kind": "refused",
                    "name": "default",
                    "problems": [
                        {"kind": "unsupported-files", "config": "default", "files": ["run.eval"]},
                        {"kind": "unplaced-files", "config": "default", "files": ["a.parquet"]},
                    ],
                }
            ]
        },
        UNSUPPORTED_FILES + " datasets also drops the data file beside them with no message, so the package names it too.",
    ),
    "search-harbor-task": (
        {
            "configs": [
                refused("default", "unsupported-files", files=["task-a/instruction.md", "task-a/task.toml"])
            ]
        },
        UNSUPPORTED_FILES,
    ),
    "search-split-name-on-a-file-that-is-no-data": (
        {"configs": [refused("default", "unplaced-files", files=["a.parquet"])]},
        "Both searches take the split name from eval.yaml, which is no data file. datasets then says that it found no data file, and the package names the one that the search left out.",
    ),
    "glob-class-negated": (
        {"configs": [refused("x", "unsupported-pattern", split="train", pattern="[!a].parquet")]},
        UNSUPPORTED_PATTERN + "In fsspec a negated class matches a slash too. The pattern is refused whatever the files are.",
    ),
    "glob-class-negated-against-a-slash": (
        {"configs": [refused("x", "unsupported-pattern", split="train", pattern="**/d[!b]a.parquet")]},
        UNSUPPORTED_PATTERN + "In fsspec a negated class matches a slash too, so datasets gives d/a.parquet.",
    ),
    "glob-class-negated-with-a-caret": (
        {"configs": [refused("x", "unsupported-pattern", split="train", pattern="[^a].parquet")]},
        UNSUPPORTED_PATTERN + "In fsspec a caret is a character of the class, and only ! negates it.",
    ),
    "glob-class-by-its-posix-name": (
        {"configs": [refused("x", "unsupported-pattern", split="train", pattern="[[:alpha:]].parquet")]},
        UNSUPPORTED_PATTERN + "In fsspec the class ends at the first ], and the second is text.",
    ),
    "glob-with-a-backslash": (
        {"configs": [refused("x", "unsupported-pattern", split="train", pattern="[\\a].parquet")]},
        UNSUPPORTED_PATTERN + "In fsspec a backslash is a character, not an escape.",
    ),
    "glob-any-depth-inside-a-part": (
        {"configs": [refused("x", "unsupported-pattern", split="train", pattern="**.parquet")]},
        "fsspec refuses the pattern too, but then datasets gives no config of the card. The package refuses the config that has it.",
    ),
    "glob-with-no-file-beside-a-path": (
        {"configs": [refused("x", "unmatched-pattern", split="train", pattern="nope-*")]},
        UNMATCHED_GLOB,
    ),
    "glob-with-no-file-after-a-good-config": (
        {
            "configs": [
                resolved("x", train=["a.parquet"]),
                refused("y", "unmatched-pattern", split="train", pattern="nope-*"),
            ]
        },
        UNMATCHED_GLOB,
    ),
    "path-with-no-file-before-a-good-config": (
        {
            "configs": [
                refused("x", "unmatched-pattern", split="train", pattern="nope.parquet"),
                resolved("y", train=["b.parquet"]),
            ]
        },
        "A bad config must not hide a good one. datasets does so only when the bad one is first.",
    ),
    "markdown-is-no-data-file": (
        {"configs": [resolved("x", train=["a.parquet"])]},
        TABLES_AND_TEXT + "datasets gives a .md file since its builder of Harbor tasks reads one.",
    ),
    "picture-is-no-data-file": (
        {"configs": [refused("x", "unmatched-pattern", split="train", pattern="*.png")]},
        TABLES_AND_TEXT + "The builders of media add rules of their own, so a pattern that matches only media matches no data file.",
    ),
    "two-csv-files-beside-a-parquet-file": (
        {"configs": [resolved("default", train=["train.parquet", "train_1.csv", "train_2.csv"])]},
        NO_FORMAT,
    ),
    "one-csv-file-beside-a-parquet-file": (
        {"configs": [resolved("default", train=["train.parquet", "train_1.csv"])]},
        NO_FORMAT,
    ),
    "csv-split-beside-a-parquet-split": (
        {"configs": [resolved("x", s=["a.parquet"], r=["b.csv"])]},
        NO_FORMAT,
    ),
    "undeclared-file": (
        {"configs": [resolved("x", train=["a.parquet"])], "undeclared": ["extra.parquet"]},
        "The files of the config are equal. datasets leaves the other file unread and says nothing, and the package lists it.",
    ),
}

# Each card to write: its text, and the configs to merge into it.
WRITTEN = {
    "card-with-no-data": ("T\n", {}),
    "config-merged": (
        """---
configs:
- config_name: z
  data_files: z.parquet
- config_name: default
  data_files: d.parquet
- config_name: B
  data_files: b.parquet
---
T
""",
        {"m": {"data_files": [{"split": "train", "path": "m.parquet"}]}},
    ),
    # What DatasetDict.push_to_hub merges: only the splits that it pushes
    # (dataset_dict.py:2642, arrow_dataset.py:6993-7009).
    "config-with-other-splits": (
        """---
configs:
- config_name: x
  data_files:
  - split: train
    path: old/train.parquet
  - split: test
    path: old/test.parquet
- config_name: a
  data_files: a.parquet
---
T
""",
        {
            "x": {
                "data_files": [
                    {"split": "test", "path": ["b.parquet", "c.parquet"]},
                    {"split": "dev", "path": "d.parquet"},
                ]
            }
        },
    ),
    "config-with-other-keys": (
        """---
configs:
- config_name: x
  data_files: old.parquet
  data_dir: v1
  default: true
  columns:
  - text
---
T
""",
        {"x": {"data_files": [{"split": "dev", "path": "d.parquet"}]}},
    ),
}

# Each pattern with paths to match. The patterns of the search are those of datasets itself.
GLOBS = {
    # One part.
    "*": ["a", "a.parquet", ".a", "d/a", "", "__x"],
    "*.parquet": ["a.parquet", ".parquet", ".a.parquet", "a.b.parquet", "a.csv", "d/a.parquet", "a.parquet.bak"],
    "*.png": ["a.png", "a.parquet", "d/a.png"],
    ".*.parquet": [".b.parquet", "b.parquet"],
    "?.parquet": ["a.parquet", ".parquet", "ab.parquet", "\U0001f600.parquet"],
    "a?b": ["a-b", "a/b", "ab"],
    "a*b": ["ab", "a-b", "a/b"],
    "nope-*": ["nope-", "nope-a", "nope", "d/nope-a"],
    # Any depth.
    "**": ["a", "d/a", "d/e/a", ".h/a", "__x/a", ""],
    "**/*": ["a", "d/a", ".h/.a", "", "d/"],
    "**/*.parquet": ["a.parquet", "d/a.parquet", "d/e/a.parquet", ".h/a.parquet", "__x/a.parquet", "a.csv"],
    "**/config.json": ["config.json", "d/config.json", "d/a-config.json"],
    "d/**": ["d/a", "d/e/a", "d", "d/", "e/a"],
    "d/**/a": ["d/a", "d/e/a", "d/e/f/a", "da"],
    "**/d/**": ["d/a", "e/d/a", "e/d/f/a", "d", "ed/a"],
    "**/**": ["a", "d/a"],
    "**.parquet": ["a.parquet"],
    "a**": ["a"],
    "d/a**b/c": ["d/ab/c"],
    "***": ["a"],
    # Classes.
    "[ab].parquet": ["a.parquet", "b.parquet", "c.parquet", "ab.parquet"],
    "[a-c].parquet": ["b.parquet", "d.parquet", "-.parquet"],
    "[c-a].parquet": ["a.parquet", "b.parquet", "-.parquet"],
    "[a-].parquet": ["a.parquet", "-.parquet", "b.parquet"],
    "[-a].parquet": ["a.parquet", "-.parquet", "b.parquet"],
    "[!a].parquet": ["b.parquet", "a.parquet", "!.parquet", "..parquet"],
    "[a!].parquet": ["!.parquet", "a.parquet", "b.parquet"],
    "a[!b]c": ["a-c", "abc", "a/c"],
    "a[/]c": ["a/c", "a[/]c"],
    "[]a].parquet": ["].parquet", "a.parquet", "b.parquet"],
    "[!]a].parquet": ["b.parquet", "].parquet", "a.parquet"],
    "[].parquet": ["[].parquet", "].parquet", "a.parquet"],
    "[!].parquet": ["[!].parquet", "a.parquet"],
    "a[.parquet": ["a[.parquet", "a.parquet"],
    "[*].parquet": ["*.parquet", "a.parquet"],
    "[?].parquet": ["?.parquet", "a.parquet"],
    "[A-Z]*": ["TRAIN.parquet", "train.parquet"],
    "[^a].parquet": ["a.parquet", "b.parquet", "^.parquet"],
    "[^b].parquet": ["a.parquet", "b.parquet", "^.parquet"],
    "[[:alpha:]].parquet": ["a.parquet", "a].parquet", ":].parquet", "b].parquet"],
    # Text that other globs read as syntax.
    "[\\a].parquet": ["a.parquet", "\\.parquet", "b.parquet"],
    "\\*.parquet": ["*.parquet", "\\a.parquet", "a.parquet"],
    "{a,b}-*.parquet": ["{a,b}-1.parquet", "a-1.parquet", "b-1.parquet"],
    "{1..3}*": ["{1..3}", "1", "2"],
    "+(a)-*.parquet": ["+(a)-1.parquet", "a-1.parquet", "aa-1.parquet"],
    "@(a|b)*": ["@(a|b)", "a", "b"],
    "?(a)*": ["x(a)", "a", ""],
    "*(a)": ["(a)", "x(a)", "aa"],
    "!(a)*": ["!(a)", "b"],
    "!a*": ["!a", "b"],
    "#a*": ["#a", "a"],
    "a.b*": ["a.b", "a-b"],
    "$a*": ["$a", "a"],
    # Folders.
    "*/a": ["d/a", ".h/a", "__x/a", "a", "d/e/a", "/a"],
    ".h/*": [".h/c.parquet", ".h/.d.parquet", "h/c.parquet", ".h/e/c.parquet"],
    "__*/*": ["__x/c.parquet", "x/c.parquet", "__x/d/c.parquet"],
    "d/*/": ["d/e/", "d/e"],
    "d//*": ["d//a", "d/a"],
    "./*": ["./a", "a"],
    "../*": ["../a", "a"],
    "D/*": ["D/a", "d/a"],
    "data/train-*": ["data/train-00000-of-00003.parquet", "data/train", "data/test-00000-of-00001.parquet"],
    # The patterns of the search.
    data_files.SPLIT_PATTERN_SHARDED.replace("{split}", "*"): [
        "data/train-00000-of-00001.parquet",
        "data/train.clean.100-00000-of-00001.parquet",
        "data/my-split-00000-of-00001.parquet",
        "data/train-00000-of-00001-0b3f1c.parquet",
        "data/train-0000-of-0001.parquet",
        "data/train-00000-of-00001",
        "data/d/train-00000-of-00001.parquet",
        "train-00000-of-00001.parquet",
    ],
    **{
        pattern: [
            "train/a.parquet",
            "d/train/e/a.parquet",
            "train-1/a.parquet",
            "partial-train/a.parquet",
            "my train 2/a.parquet",
            "trained/a.parquet",
            "TRAIN/a.parquet",
            "train",
        ]
        for pattern in data_files.DEFAULT_PATTERNS_SPLIT_IN_DIR_NAME[datasets.Split.TRAIN][:4]
    },
    **{
        pattern: [
            "train.parquet",
            "d/train.parquet",
            "train",
            "train_test.parquet",
            "my_train_1.parquet",
            "my-train.parquet",
            "train1.parquet",
            "trained.parquet",
            "TRAIN.parquet",
        ]
        for pattern in data_files.DEFAULT_PATTERNS_SPLIT_IN_FILENAME[datasets.Split.TRAIN][:2]
    },
    "**/*.eval": ["run.eval", "logs/run.eval", "run.eval.json"],
    "**/task.toml": ["task.toml", "task-a/task.toml", "my-task.toml"],
    "**/instruction.md": ["instruction.md", "task-a/instruction.md", "my-instruction.md"],
}


def error_json(error, root):
    message = str(error).replace(str(root), "<root>")
    message = re.sub(r"(with any supported extension) \[.*\]", r"\1 [...]", message)
    return {"class": type(error).__name__, "message": message}


def config_json(root, name):
    try:
        found = load_dataset_builder(str(root), name).config.data_files
    except Exception as error:
        return {"name": name, "error": error_json(error, root)}
    # A split that the search finds is a NamedSplit, not a str.
    return {
        "name": name,
        "splits": {str(split): [os.path.relpath(file, root) for file in files] for split, files in found.items()},
    }


def case_json(root):
    # The error of a case is its golden, whatever its class.
    try:
        parameters = dataset_module_factory(str(root)).builder_configs_parameters
    except Exception as error:
        return {"error": error_json(error, root)}
    return {
        "defaultConfig": parameters.default_config_name,
        "configs": [config_json(root, config.name) for config in parameters.builder_configs],
    }


def written_json(text, merged):
    card = DatasetCard(text)
    # With no config to merge, it changes nothing.
    MetadataConfigs(merged).to_dataset_card_data(card.data)
    return {"text": text, "merged": merged, "written": str(card)}


def glob_json(pattern, paths):
    try:
        regex = re.compile(glob_translate(pattern))
    except ValueError:
        return "raises"
    return {path: regex.match(path) is not None for path in paths}


def prettier(value, indent="", used=0):
    """JSON as the repository's Prettier leaves it: a list of texts that fits 80 columns is on one line."""
    if not isinstance(value, (dict, list)) or not value:
        return json.dumps(value)
    if isinstance(value, list) and all(isinstance(each, str) for each in value):
        line = json.dumps(value)
        if len(indent) + used + len(line) + 1 <= 80:
            return line
    inner = indent + "  "
    if isinstance(value, dict):
        keys = [json.dumps(key) + ": " for key in value]
        items = [key + prettier(each, inner, len(key)) for key, each in zip(keys, value.values())]
    else:
        items = [prettier(each, inner) for each in value]
    opening, closing = "{}" if isinstance(value, dict) else "[]"
    return opening + "\n" + ",\n".join(inner + item for item in items) + "\n" + indent + closing


def write(name, value):
    (TESTING / name).write_text(prettier(value) + "\n", encoding="utf-8")


rules = {name: rule for rule, names in RULES.items() for name in names.split()}
folders = {each.name for each in (TESTING / "cases").iterdir() if each.is_dir()}
assert folders == set(rules), folders ^ set(rules)

cases = {name: {"rule": rule, **case_json(TESTING / "cases" / name)} for name, rule in rules.items()}
divergences = [
    {
        "case": name,
        "datasets": {key: value for key, value in cases[name].items() if key != "rule"},
        "package": package,
        "reason": reason,
    }
    for name, (package, reason) in DIVERGENCES.items()
]
written = {name: written_json(text, merged) for name, (text, merged) in WRITTEN.items()}
write(
    f"datasets-{VERSIONS['datasets']}.json",
    {"versions": VERSIONS, "cases": cases, "divergences": divergences, "written": written},
)
write("glob-translate.json", {pattern: glob_json(pattern, paths) for pattern, paths in GLOBS.items()})
