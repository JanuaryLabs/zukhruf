# Evals

An eval sends inputs to a harness and scores each answer against its label. This context scores the answers and shows them on pages. The answers have different shapes, so each shape has its own family, and all families share one core. The words of each family are under its heading, and the words of the pages are under "Reports".

## Language

### The core

**Harness**:
The program that sends the input of one test to a model and gives the answer, such as the own promptfoo provider of an app (ADR 0005). A caller can run one harness two times on the same tests, with two models (ADR 0004). The package does not run a harness.

**Runner**:
The program that runs the tests through a harness, loads the dataset, stores the results, shows them and adds the ratios of many answers. promptfoo is the runner today (ADR 0001). Design for review (#6108): the runner runs and stores, and `./report` shows (see Reports). The package has no runner: `./promptfoo` is an adapter for one, and the core does not know any runner (ADR 0004 of `./structured`).

**Answer**:
What the harness gave for one test, such as a record, a label or a ranked list.
_Avoid_: output, response, prediction (runner words)

**Shape of an answer**:
The kind of value that an answer is: a structured value, a set of labels, a ranked list or a partition. Each shape has one family.

**Family**:
The scorers of one shape of answer and their rules, under one import path, such as `./classification`. A family imports only the core, and never another subpath.
_Avoid_: module, plugin

**Reference implementation**:
The program whose numbers a family must give, bit for bit, such as scikit-learn's `sklearn.metrics` for classification. A family is named by the shape of its answers, never by its reference implementation.
_Avoid_: oracle (a test word), golden (a test name)

**Case**:
What one test gives a scorer besides the answer: the expected value and its weight. A family can add to it, such as the JSON Schema of a structured case.
_Avoid_: test row, sample (runner words)

**Weight**:
How much one case counts in a weighted average. A case weighs what its test gives, else 1.

**Case reader**:
A rule that reads a case from the plain object that a runner holds for one test, such as the vars of a test.

**Comparer**:
The rule of a family that compares an answer with its case and gives the input of the scorers: `TreeWalk` in `./structured`, `LabelComparer` in `./classification`. A comparer works once for each answer, and each scorer reads its result.
_Avoid_: comparator (that is the rule for two leaves in `./structured`)

**Scorer**:
An object that gives one ratio for one input, such as `new Recall(new ClassMatches('program'))`. A scorer is named by what it measures. It keeps no result. It declares its direction, whether a higher value is a better answer (`higherIsBetter`): false for `Unjudged` and `BrierScore`, true for the other scorers of the package.
_Avoid_: metric (a metric adds the values of many answers)

**Ratio**:
A part and a whole, such as 2 right labels of 3 expected labels. Its value is the part divided by the whole, and 0 when the whole is 0.

**Matches**:
The counts of one input that precision, recall and the F-measure read: the hits, the actual and the expected. Each family gives its own matches.

**F-measure**:
The weighted harmonic mean of precision and recall, with a weight β: F1 when β is 1, F0.5 when precision counts more. Its part is (1 + β²) × hits, and its whole is β² × expected + actual.

**F-measure form**:
The arithmetic that gives the value of an F-measure. Two forms give the same number in algebra and different numbers in the last bit: the counts form (scikit-learn) and the precision-recall form (van Rijsbergen, SOB). These two names are the names of this package.

**Penalty**:
A factor in [0, 1] for one input, as BLEU's brevity penalty is. The factor 1 is no penalty. A penalty is also a scorer: its ratio is the factor over 1.

**Gate**:
The penalty whose factor is 0 or 1. A gate says what it checks and why it fails.

**Penalized**:
A scorer whose part is multiplied by the factor of each of its penalties, for each answer. Its whole stays.

**Grouped scorer**:
A scorer that gives one ratio for each group of an input, such as each field (`PerField`) or each class (`PerClass`), under the label of the group and its own label. A group is a part of the input or a projection of it, such as the actual items of one kind. It is a breakdown, so its ratios stay out of the score of the record.

**Scorer set**:
A scorecard scorer that holds labelled scorers and grouped scorers. Its comparer makes the input once. It passes when each of its gates holds.

**Scorecard scorer**:
An object that scores one answer against its case and gives a scorecard. It keeps no result.

**Scorecard**:
The result of a scorecard scorer for one answer: passed, reason, checks and named ratios.

**Check**:
One part of a scorecard that passes or fails on its own: a name, passed, a score and a reason (`Check` in `src/scoring/scorecard.ts`). A scorer set gives one check for each of its gates, under the label of the gate, and the scorecard passes when each check passes (`src/scoring/scorer-set.ts`). `./promptfoo` gives each check to the runner as one component result.

**Metric**:
A value over many answers, such as a mean of `Totals`, an interval of `Bootstrap` or a macro average of `ClassCounts`.

**Ratio of sums**:
The sum of the parts of many ratios divided by the sum of their wholes.

**Totals**:
The ratio of sums of each name over many scorecards.

**Micro average**:
A ratio of the counts of all answers added together, such as all hits divided by all expected labels. `Totals` gives it for a plain scorer.

**Samples average**:
The mean of the values of the answers, as scikit-learn's `average='samples'` takes it. `Totals` gives it for a `SampleAveraged` scorer.
_Avoid_: macro average (that is the mean over the classes)

**Bootstrap interval**:
The interval of a score of one experiment: many resamples draw the tests of the experiment again, with replacement (each test the mean of its epochs times its weight), `Experiment#total`, the ratio of sums of those test units, gives each resample a value (it equals `Totals` of the scorecards only when every test has the same number of epochs), and two quantiles of those values are its ends (ADR 0010). A resample whose tests have no whole has no value and is left out; the interval says how many resamples it kept (#6267).

**Experiment**:
The scorecards that one model gives on many tests of one harness, each with its test id and its weight. A paired comparison reads two experiments (ADR 0004). Braintrust and LangSmith call one scored pass over a dataset an experiment.
_Avoid_: run (trec_eval's word for the ranked results of one system)

**Baseline experiment** and **change experiment**:
The two experiments of a paired comparison: the experiment to compare against, and the experiment with the change, such as another model. Braintrust's "baseline experiment" uses the same words.
_Avoid_: control and treatment, before and after

**Test id**:
The key that pairs a test of the baseline experiment with the same test of the change experiment. The caller gives it, because promptfoo has no stable id. Inspect AI calls it `Sample.id`, and Braintrust calls it the comparison key.
_Avoid_: row id (a case is not a row)

**Epoch**:
One answer of one run to one test. A run can have many epochs of a test, and it takes their mean, name by name. The word is Inspect AI's: promptfoo calls it a repeat, and Braintrust calls it a trial.
_Avoid_: repeat, trial

**Paired comparison**:
The comparison of two experiments on the same tests for one name: the paired bootstrap gives the difference interval, and the paired permutation test gives the p (ADR 0014). `PairedComparison` gives a verdict for one name. It draws the bootstrap first, then the permutation test, from the verdict's stream.

**Stream**:
The random indices that one verdict draws, its bootstrap's first and its permutation test's next. `PairedComparison` asks its `stream` for one by what the verdict compares (`Compared`: the ids of its two experiments and its name), so no verdict draws from another's and declaring another score, change or run moves no verdict (#8224, ADR 0014). `compareRuns` gives each verdict a NumPy generator of the declaration's seed and those names.
_Avoid_: generator (a stream may hold one; one generator for every verdict is the defect of #8224)

**Paired bootstrap**:
The bootstrap of two experiments on the same tests: each resample draws the tests with replacement, and both experiments read the same draw (Koehn 2004; Efron and Tibshirani 1993). It gives the difference interval of a verdict.

**Paired permutation test**:
The randomization test of two experiments on the same tests: each resample swaps the baseline and the change of each test, or keeps them, and the p is the share of resamples whose paired difference is as extreme as the observed one (Smucker et al. 2007; ranx's `fisher`). `PairedPermutation` of @zukhruf/statistics is scipy's `permutation_test` with `permutation_type='samples'`, two-sided. A drawn test counts the observed difference as one resample, so its p is never 0. It gives the p of a verdict (ADR 0014).
_Avoid_: bootstrap p (the p no longer comes from the bootstrap)

**Paired difference**:
For one name, the ratio of sums over the change experiment minus the ratio of sums over the baseline experiment, on the same tests (Koehn 2004). When each whole and each weight is 1, it is the mean of the differences of the tests.

**Difference interval**:
The 95% BCa interval of the paired difference over the bootstrap resamples, read with the observed paired difference and the jackknife that leaves out one test at a time (ADR 0023), with the observed paired difference: `DifferenceInterval` of @zukhruf/statistics. It is marginal: of one verdict alone, with no correction for the family it belongs to. The verdict does not read it: it follows p (`decide`: inconclusive when p is above 0.05, else better or worse by the sign of the observed difference in the direction of the name, ADR 0004).
_Avoid_: reading a non-inferiority margin from it in a family; read the simultaneous interval.

**Simultaneous interval**:
The interval of the paired difference of one tested score of a family that agrees with the family's verdict (ADR 0019), a two-sided adaptation of gMCP's `simConfint`. A score that passes has the half-line from 0 on the side of its change − baseline, [0, ∞) or (−∞, 0]. A score that does not pass has the bootstrap's BCa interval at its local level (ADR 0023), its share of 0.05 in the graph once the graph has rejected what it rejects, or no bound when that share is 0, such as a secondary score behind a closed gate. `simultaneousNotation` writes it as the report does. It targets a joint coverage of 0.95 for the family; Strassburger and Bretz (2008) prove that for gMCP's one-sided intervals, not for this adaptation, whose direction comes from the sign of a two-sided test (stepwise procedures do not control directional errors in general: Shaffer 1980, Finner 1999). `AdjustedVerdict.simultaneous`.

**Effect size**:
A tested verdict's observed difference, the ratio-of-sums difference change − baseline, over the sample standard deviation (ddof 1) of the tests' delta-method terms (Deng, Knoblich and Lu 2018): each side's (n − R·d) / d̄ of a test's unit, the change's minus the baseline's. It has the sign of the difference. When every test has weight 1 and whole 1 it is Sakai's paired effect size and MLflow's `effect_size`, the mean of the per-test differences over their deviation (ADR 0022). When every term is the same, up to floating-point noise, the deviation is 0 and the effect size is the observed difference: `EffectSize` of kind `constant`, never NaN.

**Verdict**:
The result of a paired comparison for one name: better, worse or inconclusive, with the paired difference, its difference interval, the p of the paired permutation test, the smallest p that test could give for its tests, the means of the two runs, its effect size, and the counts of the tests; or untested, with the counts of the tests only, when the runs have fewer than two tests or no resample gives the name a whole in both runs (#6267, #7757). The words better, worse and inconclusive come from the `ChangeVerdict.result` of mteb's paired bootstrap test, which #6112 deleted. The p-value has no correction: a caller that tests many names corrects it, such as with Holm.

**Primary score**:
The one score of a comparison that is chosen before the runs, and that a ship decision reads first. In a family of k changes it starts with 0.05 / k, and the secondary scores of its change wait for it (ADR 0013). `ManyToOneVerdicts` gives the verdicts of each change, and `Verdicts` of `./report` renders those of one change.

**Secondary score**:
A score of a comparison other than its primary score: the FDA's secondary endpoint. It holds weight of the family only once its primary score passes as better, so it can pass only behind an open gate (ADR 0013).

**Family**:
The set of tests whose combined chance of a false "better" or "worse" a comparison keeps at 0.05: the family-wise error rate (FWER). The family of `ManyToOneVerdicts` is the changes whose primary score is tested and their tested secondary scores; the family of `AllPairsVerdicts` is the pairs that have a p. An untested score leaves the family (#6267). A change's verdict is read with its family: "corrected for 3 changes".

**Gate**:
The rule that a change's secondary scores can pass only when its primary score is better (serial gatekeeping, Dmitrienko and Tamhane 2007). An open gate holds secondary scores of any result. A closed gate, after a primary score that is worse, inconclusive or untested, holds secondary scores that are inconclusive or untested: each has its p and an adjusted p that the graph does not reject at 0.05, or 1 behind a worse primary score, whose weight goes to the other changes' primary scores (rule (c)).

**Many-to-one** and **all-pairs**:
The two designs of a comparison of many experiments, by the names of R PMCMRplus and of multcomp's Dunnett and Tukey contrasts. Many-to-one compares k changes with one baseline: k tests (`ManyToOneVerdicts`). All-pairs compares every pair of k experiments on one score: k(k − 1) / 2 tests, with no baseline and no gate (`AllPairsVerdicts`). A two-run comparison is many-to-one with one change. A declared design is data, `{ kind, … }`; `ComparisonDesign.from(design)` is its strategy, which names the runs and the measures that it compares, from the declaration alone, and gives its verdicts by the paired test that `verdicts` takes. `compareRuns` asks it, and a host reads from it which runs a declaration compares (#8245).

**Improvements**, **regressions** and **ties**:
The tests whose value is better, worse or the same in the change experiment, by the direction of the name. Braintrust's `summarize()` gives improvements and regressions. "Ties" is the label of this package.

**Direction**:
If a higher value of a name is better: `higherIsBetter`, as lm-evaluation-harness gives each metric a `higher_is_better`. Each scorer declares it (ADR 0015). The caller gives it for a name, because a scorecard holds names and not scorers, and reads it from the scorer of that name. A host that holds only the name looks the direction up in the list of measures with `byName`, which refuses a list that names one measure twice. The Brier score and `Unjudged` are lower-is-better.

**Scorer assertion**:
A scorer with its weight, the threshold at which it passes, and the metric it reports under. It reads the case from the vars of the test. An assertion module gives it to promptfoo.

**Assertion module**:
The module that promptfoo loads the function of a scorer assertion from. A config names its scorer assertions, and gets JSON assertions with file references.

**Failed call**:
A model call that failed for its one test, also after its retries, such as a timeout or a 500. The harness gives the answer null for it, so its case keeps its expected values in the wholes (ADR 0005). HELM calls it a non-fatal error, and Inspect AI calls it an errored sample. `FailedCall` of `./promptfoo` is a coinage of this package.
_Avoid_: error row, failed sample

**Answer null**:
The answer of a failed call: the text `null`. Each family reads it as no answer: in `./structured` it is unparsed, and in `./classification` it is an actual label outside the class set.

**Failure of the run**:
A failure that each call would have, such as a 401. It is not a failed call. The provider throws it, so the result stays an error result, and `promptfoo retry` runs it again. HELM calls it a fatal error.

**Error result**:
A promptfoo result whose `failureReason` is `ResultFailureReason.ERROR`. promptfoo does not grade it, so its case adds nothing to the wholes. The word is promptfoo's. An error result that an `afterEach` hook graded on the answer null is a failed call, and `PromptfooSamples` reads it as one; an error result with no named scores was neither retried nor graded, and refuses the run (ADR 0009).

**Unscored answer**:
An answer that no assertion scored: promptfoo graded its result as failed with no named score, because an assertion threw or failed without a score. A thrown assertion is a defect of the scorer, not a failed call, so the score of its test is unknown, not the score of the answer null. promptfoo 0.126.0 writes a thrown assertion and one that returned `false` the same way, but for the reason, and `PromptfooSamples` refuses the run with an `UnscoredAnswerError` that holds each such test and epoch with promptfoo's reason (ADR 0009).
_Avoid_: thrown assertion (the reader cannot tell a throw from a failure)

**Decision**:
Whether one change ships against its baseline, under a decision rule declared before the runs: `ship` or `dont-ship`, with the status of each measure as its reason. Spotify's risk-aware Decision Rule 2: ship when a success measure won (or the rule has none), every guardrail is safe and no success measure lost (ADR 0020). `RiskAwareDecision` decides it from the bootstrap distribution of `PairedComparison`.
_Avoid_: verdict (a verdict is of one name; a decision reads many, each in its role), recommendation

**Decision rule**:
The roles of the measures of a decision, declared in advance: its success measures, its guardrails with their margins, and its secondary measures. It has a success measure or a guardrail. `DecisionRule`; the direction of each measure is its scorer's, never the rule's.
_Avoid_: rule kind (a rule is roles, not a test name; the role says the test)

**Success measure**:
A measure that the change sets out to improve: Spotify's success metric, GrowthBook's goal metric. Each gets a superiority test, Bonferroni-corrected over the success measures; its status is won, lost or neutral.

**Guardrail**:
A measure that the change must not make worse by more than its margin, and is not trying to improve, such as a latency or a recall that a cheaper change keeps. Each gets a non-inferiority test at 0.05 with no correction; its status is safe, lost or neutral.
_Avoid_: holdout (a population held back from a feature for months)

**Margin**:
The largest loss of a guardrail that a change may have and still ship, a finite number above 0: `{ absolute }` in the measure's units, or `{ relative }`, a share of the baseline's mean, which must be above 0, as Spotify's confidence reads its non-inferiority margin. The threshold of change − baseline is −margin where higher is better and +margin where lower is.

**Superiority**:
The one-sided test that the change is better than the baseline: the bound of change − baseline on the side of its direction lies beyond 0, at 1 − 0.05 / (the number of success measures). A success measure that passes it won.

**Non-inferiority**:
The one-sided test that the change is not worse than the baseline by more than the margin: the bound of change − baseline lies beyond −margin (or +margin where lower is better), at 0.95. A guardrail that passes it, and is not lost, is safe.

**Deterioration**:
The one-sided test that the change is worse than the baseline, of each success measure and guardrail, each at 0.05 over the number of success measures and guardrails (Bonferroni, Spotify's Prop 4.1). A measure that is worse beyond chance is lost, also a guardrail within its margin, and the decision is `dont-ship`.

### Classification

**Label**:
The class that an answer states or that a case expects: an int or a string, as scikit-learn reads a label.
_Avoid_: category, tag, target

**Actual labels** and **expected labels**:
The labels of an answer and the labels of its case. One label is a set of one label.

**Multiclass**:
Each answer and each case has one label of many classes.

**Multilabel**:
Each answer and each case has a set of zero or more labels.

**Label indicator matrix**:
Multilabel labels as a matrix of 0 and 1: a row for each answer and a column for each class. A 1 says that the answer has the class of its column. scikit-learn's `type_of_target` calls this layout `multilabel-indicator`. `ClassCounts.ofIndicators` reads an expected matrix and an actual matrix. Each column is a class, also when no answer has it. A row of another length or with a value that is not 0 or 1 gives a `RangeError` (`src/classification/class-counts.ts`; `class-counts.test.ts` checks the value).

**Class**:
One label that the counts follow, such as `program` of the page kinds.

**Class set**:
The classes of the task, in the order that the caller gives. scikit-learn calls it `labels`. The caller gives it, and the answers never add a class. A label outside the class set counts in no class. So an actual label outside it, such as the answer null, is a miss of the expected class (ADR 0006).

**Positive label**:
The class whose scores a binary average gives.

**Counts of a class**:
For one class over many answers: the true positives (both sides have it), the predicted (the answers have it) and the true (the cases have it). scikit-learn's `multilabel_confusion_matrix` gives the same counts.

**Support**:
The true count of a class: the cases that have it.

**Macro average**:
The mean of the scores of the classes.

**Weighted average**:
The mean of the scores of the classes, weighted by their support.

**Binary average**:
The score of the positive label only.

**Confusion matrix**:
The count of each pair of an expected class and an actual class, with the classes of the class set in its order. A pair with a label outside the class set has no count.

**Accuracy**:
The answers whose actual labels are their expected labels, divided by the answers. For multilabel answers, scikit-learn calls it the subset accuracy.

**Probability**:
The chance of one class that an answer gives: a number in [0, 1].

**Brier score**:
The mean squared difference between the probability of each class in the answer and its expected label, as scikit-learn's `brier_score_loss` gives it.

### Ranking

**Id**:
The string that names one document or one query, the same in the corpus, the queries, the qrels and a run: ir_datasets' `doc_id` and `query_id`. It is never the empty string, which names nothing and which no line of a TREC file can hold, so each part of `./ranking` that takes ids refuses it (ranking ADR 0029). A string of white space only is an id, which the TREC formats cannot write.
_Avoid_: key, docno (trec_eval's word)

**Ranked list**:
The answer of one query: the ids of documents in the order of their rank, or scored ids that trec_eval 10.0's order ranks (the score as a double from the highest, then the greater id by code points). A ranked list holds each document once.
_Avoid_: run (the ranked lists of all queries), results

**Qrels**:
Query relevance judgments: for each query, the grade of each judged document, by its id. The word is trec_eval's (`get_qrels.c`). A grade is a whole number. `Qrels` holds the judgments of every query; a format reads and writes them as TREC qrels lines, BEIR's qrels TSV or ranx's qrels JSON, the on-disk qrels of an eval (ranking ADR 0010). `QrelsBuilder` builds them from rows, one grade a row, for a file that has no text, such as parquet (ranking ADR 0028). `QrelsCase` holds the judgments of one query, and `QrelsVarsCase` reads them from `vars.expected` of a test.
_Avoid_: ground truth, labels (a label is a class of `./classification`)

**Run**:
One system's scored documents for each query, and the run's name: trec_eval's run file and its `run_id`, ranx's `Run` and `Run.name`. `Run` gives each query's ranked list in trec_eval's order, and the format `TrecRun` reads and writes it as TREC run lines (ranking ADRs 0007 and 0009). A run may answer no query, as pytrec_eval and trec_eval score an empty run: its file has no line, so the reader names the run, as ranx's `Run.from_file(path, name=...)` does (#8269). The core's class of the scorecards of one model is `Experiment`.
_Avoid_: rankings, results, submission

**Scored document**:
One document of a run and its score, ir_measures' `ScoredDoc`.

**trec_eval's order**:
The order of the documents of one query: the score as a double from the highest, then the greater id by code points (`form_res_rels.c`). A run and `RankingComparer` order by it (ranking ADR 0002).

**Query set**:
The queries that a score of a run counts. trec_eval's default, `'intersection'`, is the queries of the qrels that the run holds; its `-c`, `'complete'`, is every query of the qrels, and a query that the run lacks scores 0. A query of the run that the qrels lack counts in neither. `RunSamples` takes it, with no default (ranking ADR 0011).

**Query**:
What one topic asks of the corpus, by its id: a string, the default, or a host's record, such as an information need and its keywords. `Topics<Q>` and the classes that extend it hold each query as a `Q`, plain data that survives `structuredClone`. Nothing in the package reads a query: the scorers and the pool read ids only, as ranx and pytrec_eval do, and a layout reads and writes each row of `queries.jsonl` with a `QueryFormat<Q>`. `TextQuery`, the default, reads `text` and ignores the other fields, as BEIR and MTEB read a query (ranking ADR 0019).
_Avoid_: question (a query may hold no question), prompt

**Corpus**:
The documents of a collection, each by its id with its `title` (optional) and its `text`. `Corpus` keeps the documents in their files and holds only the corpus index, as ir_datasets' `docs_store()` does: `size` and `has(id)` read the index, `get(id)` gives a `Promise` of one document, and `for await` gives each document in the order of its file (`docs_iter()`). It opens its file for each `get` and each pass and holds no open file. A layout builds the corpus of a file; `MemoryCorpus` is the corpus of a `Map`, for tests and for hosts that build topics in code (ranking ADR 0022).
_Avoid_: corpus map (the corpus is no `Map`: its `get` is asynchronous, and it has no `keys` or `values`), docstore (ir_datasets' own file of documents, which the package does not build)

**Corpus index**:
The map in memory from each id of a corpus to the place of its row in the split: the byte offset of its line in JSON Lines files, or its row number in parquet files, counted on from one file to the next, so the place also names the file. A layout builds it in one pass over the files, the same pass that checks each row. It is the one part of a corpus that grows with the heap: 710 MB for the 8,841,823 passages of MS MARCO (ranking ADR 0022).
_Avoid_: id map, offsets (a parquet index holds rows, not offsets)

**Row**:
One JSON object of a JSON Lines file, or one row of a parquet file, that `./ranking` reads: a document, a query, a grade or a ranked list. `Row` holds its fields and `where`, its place, such as `corpus.jsonl: line 2`, or `line 2` for text with no file, with which each refusal starts. `parseRow` reads one from a line. Its id is a string: a number id is its string, as BEIR's Hugging Face loader casts it, so the corpus and the qrels name a document alike. The empty string is no id, and its row is refused (ranking ADR 0029).
_Avoid_: record (a host's query, ranking ADR 0019)

**Row group**:
A block of rows of a parquet file, whose columns are compressed one by one, so a reader decodes one row group without the others. The footer of the file counts the rows of each, and names the byte range and the number of values of each of its column chunks, one chunk for each leaf of the schema. A layout refuses a file whose byte ranges or counts do not fit. hyparquet reads a corpus one row group at a time, and `get` of a parquet corpus decodes the one row group that holds its row: 1,000 rows or fewer in each Hugging Face file measured (ranking ADR 0022).
_Avoid_: page (a part of one column inside a row group), chunk, batch

**Split files**:
The files that hold one split of one config of a Hugging Face dataset card, in order: the paths of the card, each name as it is and each glob, such as `corpus/test-*`, as its matches in the order of their bytes. `DatasetRepository` of `@zukhruf/hugging-face` gives them. A **shard** is one of these files, such as `test-00000-of-00004.parquet`, which `push_to_hub` writes at about 500 MB each. A split reads its shards one after another, as datasets' parquet builder walks them by `file_idx`, and all of them have one extension, `.jsonl` or `.parquet` (ranking ADR 0022).
_Avoid_: partition (a word of databases for data split by a key; shards split by size), part, chunk

**Topics**:
The corpus and the queries of a collection with no grades yet, with `ignoreIdenticalIds`: TREC's word for the queries before any judgment, as trectools and PyTerrier's `get_topics()` use it; ir_datasets' `msmarco-passage/eval` is the same parts. `Topics` holds them and refuses an empty corpus, an empty list of queries, an empty query id and a corpus whose `has('')` is true (ranking ADR 0029). A depth-k pool pools from them, and `layout.readTopics(fileSystem)` reads them from a folder that has no qrels file yet (ranking ADR 0018).
_Avoid_: unjudged collection, queries alone (the topics hold the corpus too)

**Topics with qrels**:
Topics and the qrels made so far, which judge one query of the topics or more and may leave others unjudged: the state of a collection between two judgings, as TREC keeps the judgments of earlier rounds when it pools again; ir_datasets' `msmarco-passage/dev` holds qrels for a subset of its queries the same way. `TopicsWithQrels` extends `Topics`, holds them and refuses a judged query that the queries lack and a judged document that the corpus lacks. A depth-k pool keeps their grades (ranking ADR 0018).
_Avoid_: judged topics (ir_datasets' `/judged` subsets keep only the queries with qrels, a test collection), partial collection

**Test collection**:
The corpus, the queries and the qrels of a retrieval eval (Cranfield; TREC), with `ignoreIdenticalIds`: topics whose every query is judged. `TestCollection` extends `TopicsWithQrels`, holds them and refuses parts that do not agree: a judged query that the queries lack, a query that the qrels do not judge, and a judged document that the corpus lacks. `ignoreIdenticalIds` says that the queries are documents of the corpus under the same ids, so a ranked document whose id is its query's id is not scored (BEIR's and MTEB's `ignore_identical_ids`). A layout reads the parts and writes a `TestCollection` (ranking ADRs 0008 and 0014).
_Avoid_: dataset (it names any data), benchmark (a test collection with its measures)

**Layout**:
The files of a test collection and the Data Mapper that reads the corpus, the queries and the qrels from them through a `FileSystem` of `@zukhruf/fs`, as a `SplitData` (MTEB's `RetrievalSplitData`), reads the corpus and every query of a folder with no qrels yet as a `TopicsData` (`readTopics`, ranking ADR 0018), and writes `Topics` to a folder, with the qrels file only for a `TopicsWithQrels` such as a `TestCollection`: `BeirLayout` (`corpus.jsonl`, `queries.jsonl`, `qrels/<split>.tsv`), `JsonQrelsLayout` (`qrels.json` in place of the TSV) and `HfDatasetLayout` (the split files that the `configs` of a Hugging Face dataset card name, JSON Lines or parquet, ranking ADRs 0015 and 0022). A layout reads each file of the corpus and the queries in one pass as a stream, and never reads them whole. Each takes an optional `queries`, the `QueryFormat<Q>` of its rows of queries; with none it is a `Layout<string>` that reads `text` (ranking ADR 0019). Its `toJSON()` describes it, `{ format: 'beir', split }`, `{ format: 'json' }` or `{ format: 'hf', subset, split }` (ranking ADR 0013).
_Avoid_: loader, dataset reader

**Refused data**:
What a file of a test collection, a run, scores, a verdicts or decision file or a dataset card holds and its reader does not accept, or parts read from the files that do not agree. A `RefusedDataError` says it, and no other error does: an error of the file system or a mistake in the code keeps its own class. The message for a file of a test collection, a run or scores starts with its place: the file, then the line or the row, then the reason. The reason for a verdicts or decision file starts with the JSON path (ranking ADR 0028).
_Avoid_: invalid argument (a caller's value, which a `RangeError` or a `TypeError` refuses), parse error (a file that parses can still be refused)

**Hugging Face subset**:
A named part of a Hugging Face dataset repository with its own corpus, queries and qrels, as MTEB's `hf_subset`: the configs `<subset>-corpus`, `<subset>-queries` and `<subset>-qrels` of the dataset card (MTEB `retrieval_dataset_loaders.py:155-200`). Each config has splits, and the splits of the qrels are the query sets, such as `dev` and `test`. `HfDatasetLayout` takes it as `subset` (ranking ADR 0015).
_Avoid_: config (one entry of the card's `configs`; a subset has three), subset alone (in `./structured`, a subset has its own scorers)

**Format**:
How one file of qrels, of a run or of its scores is written: a Strategy with `parse(text)` and `stringify(value)`. `TrecQrels`, `BeirQrels`, `JsonQrels` and `JsonLinesQrels` implement `QrelsFormat`; `TrecRun` and `JsonLinesRun` implement `RunFormat` (the JSON Lines pair reads the keys a host names, ranking ADR 0024; `QrelsKeys` names those of a grade), whose `parse(text, { name })` is given the run's name (ranking ADR 0013, #8269). A format knows no file: its refusal starts with the line, such as `line 2: `, or is the reason alone, and a layout puts the name of the qrels file before it (ranking ADR 0028); `TrecRes` reads and writes the run scores as trec_eval's `-q` text, trectools' name for that file (ranking ADR 0016). `JsonVerdicts` reads and writes a comparison's result (ranking ADR 0017). `QueryFormat<Q>` is the format of one row of a queries file: `parse(fields)` and `stringify(query)` take and give the row's fields beside its `_id`, its `fields` give the parquet schema of each field (ranking ADR 0023), and `TextQuery` implements it for a string, `text` a UTF8 string (ranking ADR 0019).
_Avoid_: parser, serializer (each names one direction)

**Relevance evaluator**:
The scorer of runs on qrels alone, as pytrec_eval's `RelevanceEvaluator(qrels, measures).evaluate(run)`, or on one test collection (ranking ADR 0026), with a list of measures, each under its own name. `RelevanceEvaluator` holds the qrels or the collection and the measures, refuses a list that names one twice, and `evaluate(run)` gives the run scores and the mean of each measure (`meanScores`, ranx's `run.mean_scores`, through `Totals`). It scores each judged query, a query that the run lacks as 0 (trec_eval's `-c`), and drops a query's own document first only when given a collection that sets `ignoreIdenticalIds` (ranking ADRs 0016 and 0026).
_Avoid_: run scorer, evaluator alone (pytrec_eval's full name says what it evaluates)

**Run scores**:
The value of each measure for each query of one run, and the run's name: the lines of trec_eval's `-q` output, ranx's `run.scores`. `RunScores` holds them as measure → query → value. The `all` line of each measure in the `-q` text is trec_eval's mean, a plain sum over the count, which can differ from `meanScores` in the last bit (ranking ADR 0016).
_Avoid_: scores file (the file is the host's; `TrecRes` gives its text)

**Run scorecards**:
The scorecards of a run's scores: one for each query, each measure a `Ratio(value, 1)` and each query a test of weight 1, so a measure's total is its mean over the queries, as trec_eval's is. `RunScorecards` gives them as an `Experiment` for a comparison, or as the samples of a `RunLog` with each query's ranking in the run (ranking ADR 0017).
_Avoid_: scores log (the run log is the host's; `RunScorecards` gives its samples)

**Run comparison**:
The paired comparison of runs from their run scores, ranx's `compare(qrels, runs, metrics, stat_test)`: `compareRuns` compares the design's runs on the design's measures, each in the direction of the score of its name (`{ name, higherIsBetter }`, such as a `Measure`), many-to-one or all-pairs, with one `PairedComparison` of the declaration's resamples whose stream is seeded by the declaration's seed and the names of each verdict, and gives a `ComparisonResult` with the declaration and each run's coverage. It asks the design's strategy, and has no branch on the design's kind (#8245). The runs hold the same queries for each compared measure (ranking ADR 0017).
_Avoid_: report (a page of `./report`; ranx names its result `Report`)

**Verdicts JSON**:
The text of a `ComparisonResult`, ranx's `Report.save`: the settings, then each run's coverage, then the verdicts or the families, with a 2-space indent and no time and no hash. `JsonVerdicts` parses and stringifies it; the file is the host's (ranking ADR 0017).
_Avoid_: verdicts file (the file is the host's; `JsonVerdicts` gives its text)

**Decision JSON**:
The text of a `DecisionResult`: the declaration, its test with the marginal interval the bounds are cut from, the decision and each measure with its means, its one-sided bounds with their levels and thresholds, and its status. `JsonDecision` parses and stringifies it, and refuses a status or a decision that the bounds do not give; `decideRuns` gives the result from two runs' scores (ADR 0020).
_Avoid_: decision file (the file is the host's; `JsonDecision` gives its text)

**Coverage**:
Each compared run's unjudged@k (trec_eval's `unj`), by its name, with k the depth of the pool: shown beside the verdicts, it changes none of them (ranking ADR 0017).

**Ranking**:
One ranked list compared with the qrels of its query: the document id at each rank (`ids`) and its grade (`grades`, undefined for a document that the qrels do not hold), the query's qrels (`qrels`), the relevant and the judged nonrelevant documents of the qrels, and the ideal grades. `RankingComparer` gives it, and each measure of `./ranking` reads it; a host's measure reads `ids` for a fact of a document beside its grade, such as a passage's source.

**Measure**:
A scorer of ranked lists that owns its name: `Measure`, a `Scorer<Ranking>` with a `name`. Each measure of `./ranking` prints the name that ir_measures 0.4.3 prints for it, from its options: the measure's own name, never an alias (`RR`, not `MRR`), each param that differs from its default in parentheses, `rel` before `judged_only`, then `@` and its cutoff (`Success(rel=2)@5`); the type of the name is that string. A measure prints its name, in its type and at runtime, from the options that it reads and no other, and an option that it does not read does not compile. `Unjudged@k` has no ir_measures measure and is a name of its own in the same grammar. A host's measure implements `Measure` with a name in that grammar (ranking ADR 0020).
_Avoid_: label, metric name (the measure names itself; a host never names it by hand)

**Cutoff**:
The number k of the first ranks that a measure reads, such as nDCG@10. A cutoff is a whole number of 1 or more. A cutoff beyond the end of a list reads the whole list. `AveragePrecision` and `ReciprocalRank` with no cutoff read the whole list. trec_eval writes it after the measure, `ndcg_cut_10`; ir_measures and the name of a measure after `@`, `nDCG@10`.

**Relevance level**:
The lowest grade that a binary measure reads as relevant: trec_eval's `-l`, ir_measures' `rel`. It is an option of each binary measure, `relevanceLevel`, a whole number of 1 or more; a measure without one reads 1, trec_eval's and pytrec_eval's default (ranking ADR 0005). nDCG and `Unjudged` take no level: nDCG reads the grades.

**Pool**:
The documents that a test collection graded, as trec_eval reads the qrels: each document that the qrels hold. A grade below 0 is in the pool but unjudged, such as a document that a sampled pool did not grade (trec_eval's `RELVALUE_UNJUDGED`); a document that the qrels do not hold is not in the pool (`RELVALUE_NONPOOL`).

**Depth-k pool**:
TREC's pool of the pairs to judge: for each query of the topics, the union of each run's first k documents in trec_eval's order (trectools' `TrecPoolMaker.make_pool(runs, strategy="topX")`, which pools from the runs with no qrels). `DepthPool({ depth }).pool(topics, runs)` gives a `Pool`: of `TopicsWithQrels`, a `TestCollection` among them, a pair that their qrels grade keeps its human grade, and any other pooled pair, those of a query that the qrels do not judge too, gets -1, in the pool but not judged; of plain `Topics`, every pooled pair gets -1 (ranking ADR 0018). With `ignoreIdenticalIds`, a query's own document leaves each list before the cut. `select('to-grade')` gives the pairs whose grade is below 0, the ones a judge grades (ranking ADR 0016).
_Avoid_: pool alone outside `./ranking` (`@zukhruf/pool` is a worker pool), hole (BEIR's word)

**Unjudged document**:
A document of a ranked list that the qrels do not hold, or that they grade below 0. Most measures read it as not relevant: it gains nothing, but it takes its rank. `Unjudged` gives the share of them in the first k ranks (trec_eval's `unj`).
_Avoid_: hole (BEIR's word, against the qrels of every query)

**Condensed list**:
A ranked list without its unjudged documents, in the same order (Sakai 2007). A judged-only measure (`judgedOnly: true`, trec_eval's `-J`) scores it, against the relevant documents and the ideal of the whole qrels. `Ranking.judgedOnly()` gives it.

**Confidence scores**:
MTEB's three confidences of one query, from the scores of its ranked list: the highest score (`max`), their standard deviation (`std`) and the margin between the two highest (`diff1`). `confidenceScores` gives them.

**nAUC**:
The normalized area under the abstention curve of a metric (arXiv 2402.12997): how well a confidence of each instance predicts its metric, from 0 (no better than abstaining at random) to 1 (the oracle, which abstains on the worst metrics first). `nauc` of the core gives MTEB's number (ranking ADR 0003).

### Structured

**Record**:
One structured value, such as the offers of one web page.
_Avoid_: output, response (they are runner words)

**Expected record**:
The record that a person labelled for one test.
_Avoid_: ground truth, gold (two words for one thing)

**Actual record**:
The record that the harness gave for that test.
_Avoid_: prediction, stated

**JSON data**:
The value model of the package, `JsonData` of @zukhruf/python. An int and a float stay apart, and a dict keeps the order of its keys. A JavaScript value or JSON text becomes JSON data at the boundary, through `JsonValue`. A scorer set and a scorer assertion read an actual text as JSON text.

**Unparsed**:
An actual value that is not an object or an array, such as text that is not JSON. An unparsed value has no actual leaves. The answer null is unparsed, because JSON null is not an object or an array. SOB's `None` is the same.

**Path**:
The steps to one value: keys and item positions, such as `offers`, `1`, `value`, `amount`. A path is its steps, not a string. `$.offers[1].value.amount` is only how a path is written.

**Field**:
A path without its item positions, such as `$.offers[*].value.amount`. The package can count per field. A key of a comparison spec writes a field as a JSONPath query (RFC 9535) of name selectors and the wildcard selector.

**Leaf**:
A value at a path that is not an object or an array: a string, a number, a boolean or null. Under the null rule, a null is no leaf.

**Comparison spec**:
The rules to compare two values of one kind: the alignment of each array, the comparator of all leaves, the comparator of each field, the excluded fields, and the null rule.

**Draft**:
The version of JSON Schema that reads a schema: draft 7 or 2020-12. The `$schema` keyword names it, else it is 2020-12. `JsonSchema` can set it. The validator and the type walk read one schema with the same draft, so one schema has one meaning.

**Pattern**:
A regular expression in a JSON Schema: the value of `pattern`, or a name in `patternProperties`. The package reads it as ECMA-262 with the `u` flag, as JSON Schema says (2020-12 Core §6.4). SOB's evaluate.py reads it with Python's `re`, which gives other answers for some patterns. No SOB schema has a pattern (0 of 10,177, 2026-11-06), so no SOB number depends on it. See #3903.

**Excluded field**:
A field that the walk does not compare.

**Null rule**:
How a comparison reads null. Without it, a null is a value, as JSON reads it and SOB's evaluate.py compares `None == None`. With `nullIsMissing` of the comparison spec, a null is no value, as an absent key is none: the walk gives it no leaf, so the alignment, every scorer and every report read it alike, and a null item of an array is no item (structured ADR 0015).

**Comparison**:
The result of the walk for one actual value and its case: the leaf pairs, the item pairs, and if the actual value is parsed.

**Leaf pair**:
One expected leaf and one actual leaf at the same field, or one leaf with no other side. Each side keeps its own path, and the pair has its scoring category.

**Scoring category**:
The class that the walk gives a leaf pair, as MUC-5 names them (Chinchor 1993): correct, partial, incorrect, missed or spurious (structured ADR 0017).

**Nearness**:
The comparator that makes a leaf pair partial when the comparator of its field disagrees: MUC-5's near match. The spec sets it for all fields and for one field; by default the two sides share a word.

**Alignment**:
The rule that pairs the items of one array: by position or by best match.

**By position**:
The alignment that pairs item 0 with item 0, item 1 with item 1, and so on. It is the default, and SOB's rule.

**By best match**:
The alignment that pairs the items in any order. Of all pairings, it takes the one with the most agreeing leaves (the Hungarian algorithm).

**Ordered array**:
An array whose items pair by position.

**Set array**:
An array whose items pair by best match.

**Match**:
A rule that says if two items of a set array can be a pair, such as "the two quotes are the same sentence".

**Item**:
One element of an array on one side, with its path and its value. An item that has no pair is an actual item or an expected item without a pair.

**Pair**:
One actual item and one expected item that the walk compares leaf by leaf.

**Comparator**:
A rule that says if two leaves agree, such as JSON equality, Python equality, a number in a tolerance, normalized text, or a token overlap.

**JSON equality**:
Two values agree when JSON Schema calls them equal: `1` agrees with `1.0`, and `true` does not agree with `1`. It is the default comparator.

**Python equality**:
Two values agree as Python's `==` says: `true` agrees with `1` and with `1.0`. SOB's caller gives it.

**Presence**:
The expected record and the actual record both have a value at one path. The two values can be different. A path match counts presence.

**F1 of SOB**:
SOB's evaluate.py gives each F1 as 2·p·r/(p + r): the precision-recall form of the F-measure. SOB's caller gives that form to `F1` and `TokenF1`. The default form, the counts form, gives the part divided by the whole.

**Token F1**:
The F1 of the words that an actual value shares with its expected value, as SQuAD reads words. It gives partial credit to text.

**Type precision**:
The actual leaves whose type the JSON Schema allows at their path, by the rules of its draft, divided by the actual leaves. It reads the actual record as the harness gave it, also when the record is invalid.

**Shortfall penalty**:
The penalty `min(1, (value / target) ** power)` of the value of a scorer. It is 1 when the value reaches the target. SOB gives it to image and audio records, with the F1 of the paths, the target 0.90 and the power 2.

**Subset**:
A part of a dataset that the caller scores with its own scorers, such as the modality of SOB (text, image or audio). The caller gives each test the scorers of its subset. A case has no subset.
_Avoid_: modality (a word of SOB), split (train and test are splits)

**Schema compliance**:
The actual record is parsed and agrees with a valid JSON Schema. A scorer that is gated by schema compliance gives an invalid record the part 0 and keeps its whole.

**All matched**:
Every leaf pair of a comparison agrees, and every item has a pair. Under the null rule, a null leaf does not count on either side.

### Hugging Face cards

Card, config, split, pattern, data file and problem are words of [`@zukhruf/hugging-face`](../hugging-face/CONTEXT.md), whose card `HfDatasetLayout` of `./ranking` reads and writes. All splits of a config share its column types, which datasets takes from the parquet schema of the config's first file (ranking ADR 0023). A subset of `./ranking` is three configs, where the Hub calls one config a subset.

### Reports

> **Design for review (#6108).** The words of [docs/report.md](docs/report.md). With them, the **Runner** above runs the tests and stores the results; it no longer shows them.

**Run log**:
The record of one run: each sample with the parts of its runner, and the id, label and time of the run with the parts of its runner, such as its **build** (core ADR 0007, ADR 0012, ADR 0016). A building block reads a run log. Inspect AI calls it the eval log.
_Avoid_: results, experiment (an `Experiment` holds only the scorecards of ADR 0004)

**Sample**:
One answer of a run log, to one test, in one epoch, with its case (whose weight it counts with), scorecard and metadata. It is answered, with its answer, or failed, with the answer null and its error. This core is what every runner knows; a runner that knows more adds a **part**, such as a **call** or its **model calls** (core ADR 0012, ADR 0018).
_Avoid_: row, result (runner words)

**Part**:
What a runner knows of a sample beyond its core, added to the sample's type by intersection, such as `{ readonly call: Call }` or `Calls<Call>`, a call with its model calls. A building block that reads a part takes only a run log whose samples have it (core ADR 0012).
_Avoid_: extension, optional field

**Call**:
The call to the system that gave a sample's answer: new, with its latency, or **replayed**, with none. A system read from a file of scores has no call (core ADR 0012).
_Avoid_: execution, request

**Model call**:
A paid call to a model, answered or failed, new or **replayed**, with its **request model**, its **response model** when the response names one, and its usage when the runner measured one (core ADR 0012). A sample lists the model calls its answer made, beside its own **call**: an LLM eval's answer lists its one model call, a search with an embedder and a reranker lists both, and a BM25 search none. An answer that was **replayed** whole lists only replayed model calls (core ADR 0018).

**Replayed**:
A call whose answer came from a cache of the runner or the harness, with no new call. It has no latency, as its time is a cache read. A replayed model call keeps the usage of the call that first gave the answer, and it spent nothing: what a run spent is the usage of its model calls that were not replayed. Not the provider's prompt cache, which only lowers the price of the input of a new call.

**Response model** and **request model**:
The model that generated an answer, as its response names it, and the model that a call asked for (OpenTelemetry GenAI's `gen_ai.response.model` and `gen_ai.request.model`, both on the span of the call). Both belong to a **model call**. They differ when a router serves a request with another model. A replayed answer has the response model of the call that first gave it.
_Avoid_: label (the name of a run that a page shows), served model

**Run pair**:
Two run logs on the same tests: a baseline and a change. A pair of logs with other tests cannot be built (core ADR 0007).

**Build**:
The one-off work a run did before its samples, such as embedding the corpus into an index: built this run, with its time, or reused from a cache, with no time of its own. A part of the run, not of a sample, as ann-benchmarks keeps `build_time` apart from the search (core ADR 0016).
_Avoid_: setup, warm-up, index time (a build need not be an index)

**Wall time**:
The time a run took for all its samples, with its **concurrency**, the number of calls it ran at once. A part of the run, not of a sample. `Throughput` divides the answers of a run by its wall time, as VectorDBBench's qps and Qdrant's rps divide the queries by the wall time of the search (core ADR 0017).
_Avoid_: duration (promptfoo's word for the whole eval), elapsed time

**Page**:
The sections that a host puts together, about one run, a run pair, or many runs. The inputs of its sections set when it can be written (report ADR 0001).
_Avoid_: report (the name of the subpath), reporter, dashboard, viewer

**Building block**:
A class that builds one section from its input, such as `Summary` of a run log or `Verdicts` of a run pair. A family has its own building blocks.

**Section**:
A claim and the primitives that show its numbers. What a building block gives (core ADR 0008).

**Claim**:
The title of a section, computed from its numbers, such as "No difference of deepseek over haiku beyond chance on values_recall (+4.6 [−0.6, +12.7])" (report ADR 0002).

**Primitive**:
One part of a section to draw, as data with no HTML: a table, bars, a scatter, a line, a heatmap, value pairs or a note. The set is closed (core ADR 0008).
_Avoid_: block, widget, component

**Chart**:
A primitive that draws numbers on a scale: bars, a scatter, a line or a heatmap. Each chart carries the table that a reader reads in its place, so a chart with no table cannot be built; the Markdown draws a chart as that table only (core ADR 0011).
_Avoid_: table view (the folded table that the HTML page drew from the chart's own numbers before ADR 0011)

**Renderer**:
What draws every primitive of a page in one format, such as HTML or Markdown. It visits each primitive (core ADR 0008).

**Bar**:
A value that a score must reach, on all tests or on a slice. It is met when the interval of the score is above it, missed when the interval is below it, and open when the interval holds it.

**Slice**:
The samples that share one value of a key that the host gives, such as the version of the labels, or a page with no offer.
_Avoid_: subset (a subset has its own scorers), split

**Spread**:
The range of a score over the epochs of one test. A test is stable on a score when its spread is 0 (report ADR 0005).

**Influence**:
How far the value of a score moves when one test is left out of the run: the value over every other test less the value over all. Of a run pair, how far the difference, change less baseline, moves when the test is left out of both runs. In a ratio of sums, a test's share of the whole is its weight, so a heavy test whose own value is near the score's moves it little (report ADR 0006). R's boot package and statsmodels give the same leave-one-out measure.
_Avoid_: weight (the weight of a case), heaviest test (a share, which ranks the tests in another order)

**Field error**:
The scoring category of one leaf, or the class of one item, of an answer against its case: correct, partial, incorrect, missed or spurious, the scoring categories of MUC-5 (structured ADR 0014, ADR 0017). A partial leaf disagrees with its case but is near it; `PartialCreditMatches` credits it half, and every other score counts it wrong.

**Field diff**:
An answer beside its case, with the items paired as the scorer pairs them and each leaf marked by its field error.
