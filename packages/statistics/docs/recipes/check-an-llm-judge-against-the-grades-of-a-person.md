# Recipe: Check an LLM judge against the grades of a person

**Use case.** An LLM judge grades the relevance of documents from 0 to 3, as TREC and UMBRELA grade relevance. Before the judge grades in place of a person, you compare its grades with the grades of a person for the same items. A Python program gives this agreement with scikit-learn, krippendorff and SciPy. The TypeScript eval must give the same numbers, so that a reader can compare the result with a paper or with the Python program. `CohenKappa`, `KrippendorffAlpha` and `kendallTauB` give the values of these three libraries to the last bit, except the asymptotic p-value of tau-b, which is within 4 ULP of SciPy's (ADR 0008).

**What you need.** The grades of the person and of the judge for the same items, in the same order. The grades a rater can give, in their order: `[0, 1, 2, 3]`.

## The steps

1. Give the grades in their order as `labels` of `CohenKappa` and as `domain` of `KrippendorffAlpha`, also a grade that no rater gives. The weights and the ordinal metric read the index of each grade in that list.
2. Choose the weights of the kappa: `QuadraticWeights` for grades, as `weights="quadratic"`, or `Unweighted` for labels with no order, as `weights=None`.
3. Choose the level of measurement of the alpha: `OrdinalMetric` for grades, as `level_of_measurement="ordinal"`. Give one row for each rater. Put `undefined` where a rater did not grade an item.
4. Give the two lists of grades to `kendallTauB`, as `scipy.stats.kendalltau(person, judge)` takes them.
5. Read `undefined` as "no value". Each statistic has its own cases:
   - kappa is `undefined` only when both raters gave one and the same grade to every item;
   - alpha is `undefined` when no item has grades from two raters, or when every grade of those items is the same;
   - tau-b is `undefined` when one rater gave one grade to every item, or when there are fewer than two items.
6. Check for a rater who gave one grade to every item yourself. Against a rater who gives several grades, kappa is exactly 0 and alpha has a value, so neither says "no value" (see "A person who gives one grade" below).

## The program

The Python program gives the three statistics for 12 items:

```py title="agreement.py"
# /// script
# requires-python = "==3.12.9"
# dependencies = ["scikit-learn==1.10.0", "krippendorff==0.9.0", "scipy==1.18.0", "numpy==2.5.5"]
# ///
import krippendorff
import numpy as np
from scipy.stats import kendalltau
from sklearn.metrics import cohen_kappa_score

person = [3, 2, 0, 1, 3, 0, 2, 1, 0, 3, 2, 1]
judge = [3, 3, 0, 1, 2, 0, 2, 2, 1, 3, 2, 0]

kappa = cohen_kappa_score(person, judge, labels=[0, 1, 2, 3], weights="quadratic")
alpha = krippendorff.alpha(
    reliability_data=np.array([person, judge]),
    value_domain=[0, 1, 2, 3],
    level_of_measurement="ordinal",
)
tau = kendalltau(person, judge)
print(f"kappa {float(kappa)!r}")
print(f"alpha {float(alpha)!r}")
print(f"tau   {float(tau.statistic)!r}")
print(f"p     {float(tau.pvalue)!r}")
```

Output of `uv run agreement.py`:

```
kappa 0.8333333333333334
alpha 0.8389430516867843
tau   0.7476962054560591
p     0.0031432901263645247
```

The TypeScript program gives the same values:

```ts title="agreement.ts"
import {
  CohenKappa,
  KrippendorffAlpha,
  OrdinalMetric,
  QuadraticWeights,
  kendallTauB,
} from '@zukhruf/statistics';

const grades = [0, 1, 2, 3];
const person = [3, 2, 0, 1, 3, 0, 2, 1, 0, 3, 2, 1];
const judge = [3, 3, 0, 1, 2, 0, 2, 2, 1, 3, 2, 0];

const kappa = new CohenKappa({
  labels: grades,
  weights: new QuadraticWeights(),
}).of(person, judge);
const alpha = new KrippendorffAlpha({
  domain: grades,
  metric: new OrdinalMetric(),
}).of([person, judge]);
const tau = kendallTauB(person, judge);

kappa; // 0.8333333333333334
alpha; // 0.8389430516867843
tau; // { statistic: 0.7476962054560591, p: 0.0031432901263645247 }
```

## A person who gives one grade

The SciFact judge-check of capricious had 277 pairs in its check `e5708928` of 2026-12-12. The human grade of each pair is 1, because the SciFact qrels mark each relevant document with 1. The judge (UMBRELA's prompt on DeepSeek) gave 0 three times, 1 ninety times, 2 fifty times and 3 a hundred and thirty-four times. Kappa and alpha read only the count of each pair of grades, so the order of the pairs does not change them:

```py title="scifact.py"
# /// script
# requires-python = "==3.12.9"
# dependencies = ["scikit-learn==1.10.0", "krippendorff==0.9.0", "scipy==1.18.0", "numpy==2.5.5"]
# ///
import warnings

import krippendorff
import numpy as np
from scipy.stats import kendalltau
from sklearn.metrics import cohen_kappa_score

judge = [0] * 3 + [1] * 90 + [2] * 50 + [3] * 134
human = [1] * len(judge)
warnings.simplefilter("ignore")
grades = [0, 1, 2, 3]
print("kappa", float(cohen_kappa_score(human, judge, labels=grades)))
print("kappa quadratic", float(cohen_kappa_score(human, judge, labels=grades, weights="quadratic")))
alpha = krippendorff.alpha(
    reliability_data=np.array([human, judge]),
    value_domain=grades,
    level_of_measurement="ordinal",
)
print("alpha", repr(float(alpha)))
result = kendalltau(human, judge)
print("tau", result.statistic, result.pvalue)
```

Output of `uv run scifact.py`:

```
kappa 0.0
kappa quadratic 0.0
alpha -0.45852138756103833
tau nan nan
```

The TypeScript program gives 0, 0, -0.45852138756103833 and `undefined`:

```ts title="scifact.ts"
import {
  CohenKappa,
  KrippendorffAlpha,
  OrdinalMetric,
  QuadraticWeights,
  Unweighted,
  kendallTauB,
} from '@zukhruf/statistics';

const grades = [0, 1, 2, 3];
// The count of each judge grade, 0 to 3.
const judge = [3, 90, 50, 134].flatMap((count, grade) =>
  Array.from({ length: count }, () => grade),
);
const human = judge.map(() => 1);

new CohenKappa({ labels: grades, weights: new Unweighted() }).of(human, judge); // 0
new CohenKappa({ labels: grades, weights: new QuadraticWeights() }).of(
  human,
  judge,
); // 0
new KrippendorffAlpha({ domain: grades, metric: new OrdinalMetric() }).of([
  human,
  judge,
]); // -0.45852138756103833
kendallTauB(human, judge); // undefined
```

Kappa is 0 because the observed disagreement equals the disagreement that chance gives: with one human grade, chance pairs each judge grade with 1, as the data does. So a kappa of 0 here does not say that the judge grades at random. It says that the human grades cannot show agreement beyond chance. Report the case of a rater who gives one grade by its own name, and do not read kappa there.

## What can go wrong

- **The labels in another order.** The weights read the index of each label. `labels: [0, 2, 1, 3]` gives another weighted kappa for the same grades. String labels sorted as strings put `"not relevant"` after `"highly relevant"`. Give the labels in the order of the grades.
- **A grade that no rater gives, left out.** scikit-learn and krippendorff infer the labels from the data when you do not give them. Then a grade that no rater gives is not a label, and the linear and the quadratic weights change. Give every grade.
- **A grade outside the labels.** scikit-learn leaves the pair out, and you get no message. `CohenKappa.of` and `KrippendorffAlpha.of` throw a `RangeError`, so a typo such as `4` in grades 0 to 3 does not get past the check.
- **No value.** When both raters give one and the same grade to every item, scikit-learn gives NaN for kappa, and `CohenKappa.of` gives `undefined`. When one rater gives one grade, SciPy gives NaN for tau-b, and `kendallTauB` gives `undefined`. Write what your report shows for "no value". Do not write NaN.
