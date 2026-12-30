# A measure is also parsed from its ir_measures name

Tests changed on 2026-12-30 (#11984): `parse-measure.golden.test.ts` no longer holds the test of the set of eight names and the test of `Unjudged@10`. It still reads or refuses each name of the fixture, the eight names included.

Status: Accepted 2026-12-17 (backlog #8963). It takes up the option "A parser" of [ranking ADR 0020](./0020-a-ranking-measure-owns-its-ir-measures-name.md), which waited for its first consumer, "such as a `--measure nDCG@10` flag".

Decision-makers: the zukhruf session that closed the gaps of agent-plugin #8963, from ir_measures 0.4.3 and the measurements below.

agent-plugin's optimize skill has that flag: `score.mjs --measure nDCG@10 --measure 'P(rel=2)@5'` (#8963). `./ranking` prints each measure's ir_measures name (ranking ADR 0020) and read none, so the skill wrote its own parser, `measureNamed` of `scripts/measure-names.ts`: a table of bases, a regular expression of the grammar, and a check that the measure it built prints the name it was given.

ir_measures reads a name with `parse_measure` (`util.py:328-361`): Python's `ast.parse` of the text, a base that its registry holds, named params in parentheses, then `@` and the cut-off. The registry holds each measure under its name and its aliases: `MRR` is `RR`, `MAP` is `AP`, `NDCG` is `nDCG`, `Precision` is `P`, `Recall` is `R`, `BPref` is `Bpref`. The measure that it builds prints the canonical name (`str(parse_measure('MRR@10'))` is `RR@10`). `validate_params` then refuses a param that the measure does not support, a value of another type, and a missing required cut-off (`P` and `Success` need one).

## Decision

1. **`parseMeasure(name): Measure` gives the measure of `./ranking` that ir_measures' `parse_measure` reads from the name**, the inverse of `irMeasuresName`. It reads the bases of the package's measures and their aliases in ir_measures 0.4.3's registry, and `Unjudged`, the package's own name (ranking ADR 0020, rule 5). The params `rel` and `judged_only` may come in either order and at their defaults. The measure prints its canonical name, as ir_measures' does: `parseMeasure('MRR@10').name` is `'RR@10'`, and `parseMeasure('P(judged_only=True,rel=2)@10').name` is `'P(rel=2,judged_only=True)@10'`, the package's one order (ranking ADR 0020, rule 2).
2. **A name that no measure of the package has is a `RangeError` that names it.** These are the names that ir_measures refuses (an unknown base, a param that the base does not support, a value that is not a whole number or `True` or `False`, a sign, a leading zero, a cut-off that the base needs and the name lacks, or that the base does not take), and the names that ir_measures reads and the package does not:
   - `nDCG` with no cut-off, trec_eval's `ndcg` over the whole list: the package's nDCG is `ndcg_cut` (ranking ADR 0001).
   - `rel=0` and `@0`: a level and a cut-off are whole numbers of 1 or more (ranking ADR 0001).
   - `cutoff=` in the parentheses: the cut-off is written after `@`, as `Measure.__repr__` prints it.
   - a name that only Python's parser reads, such as `nDCG @ 10` or `P@1_0`: the grammar is the printed one, with no white space (ranking ADR 0020).
   - `dcg` and `gains`: the package's nDCG reads the grade as its gain (ranking ADR 0005).
3. **A function, not a static `Measure.parse`.** `Measure` is an interface, and the function returns one of nine classes, as ir_measures' `parse_measure` is a function of its module.

## Considered Options

- **The canonical names only, so a name reads back to itself.** It refuses `MRR@10`, which hosts type (capricious wrote `MRR`, ranking ADR 0020), and ir_measures reads it. The measure still prints one name, so a result is keyed by one name whatever the host typed.
- **ir_measures' whole grammar, through a Python-expression parser.** It reads `nDCG @ 10`, `P@1_0` and `RR(cutoff=10)`, other texts of one name. No consumer writes them, and a name of the package has no white space.
- **The skill's parser, moved as it is.** It refused aliases and params out of order, and named its errors by the measure that it built. The leader decides the design (Rule of Three: the copy is forced into the design).

## Consequences

- agent-plugin's optimize skill deletes `scripts/measure-names.ts` and calls `parseMeasure`; its usage text names the bases from the README.
- A host whose user types an alias gets the canonical name back: its columns and its comparison's seeds use `RR@10` for `MRR@10` (ranking ADR 0017).
- A new measure class of `./ranking` adds its base to the table of `src/ranking/parse-measure.ts`, and the golden test fails until it does: its round trip reads every name of the fixture.

## Confirmation

- `src/ranking/parse-measure.golden.test.ts`, 200 tests: every name of `fixtures/ir-measures/expected.json`'s `cases` (160 cases, 84 names, of the nine classes) reads back to its class and its name; for each name of the fixture's `parsed`, which `generate.py` records from ir_measures 0.4.3 (`str(parse_measure(name))` after `validate_params`, or the class of its error), the package gives the same canonical name, refuses each name that ir_measures refuses, and refuses the eight names of decision 2 with a `RangeError` that says why; a test holds that set of eight to the names that ir_measures reads and the package refuses, so a new fixture name cannot pass unseen; and `Unjudged@10`, a `NameError` in ir_measures, is read.
- `generate.py` ran on 2026-12-17 with ir_measures 0.4.3 (uv's cached environment); the `cases` of `expected.json` stayed the same, byte for byte.
