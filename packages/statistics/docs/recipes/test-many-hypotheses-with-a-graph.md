# Recipe: Test many hypotheses with a graph

**Use case.** `Holm` treats each test of a family alike. Some families have an order: a secondary hypothesis counts only after its primary hypothesis is rejected, and the alpha of a rejected hypothesis goes on to the others. Bretz, Maurer, Brannath and Posch (2009) write such a rule as a **graph**. Each hypothesis holds a share of alpha, its **hypothesis weight**. When a hypothesis is rejected, its weight flows along its edges, the **transition weights**, to the other hypotheses, and the edges are updated (their Algorithm 1). `GraphicalBonferroni` gives the **adjusted p-value** of each hypothesis of such a graph: the smallest alpha at which the procedure rejects it (Bretz et al. 2011). Its values are the values of `graph_test_shortcut` of R's graphicalMCP 0.3.1, to the last bit ([ADR 0004](../adr/0004-graphical-multiple-testing-lives-here-beside-holm-with-the-values-of-graphicalmcp.md)).

**What you need.** A p-value for each hypothesis, the hypothesis weights, and the transition weights between the hypotheses.

## The steps

1. Write the hypothesis weights: `weights[i]` is the share of alpha that hypothesis i holds at the start. Each is from 0 to 1, and they sum to at most 1.
2. Write the transition weights as a matrix: `transitions[i][j]` is the share of the weight of hypothesis i that goes to hypothesis j when i is rejected. Each is from 0 to 1, each row sums to at most 1, and `transitions[i][i]` is 0.
3. Make a `GraphicalBonferroni` with both. A graph out of these bounds throws a `RangeError`.
4. Give the p-values, in the order of the weights, and alpha to `test`. It gives the adjusted p-values and which hypotheses are rejected at alpha, as `graph_test_shortcut` gives them, and the local level of each hypothesis, as `simConfint` of gMCP 0.8-17 takes it for its simultaneous confidence intervals ([ADR 0007](../adr/0007-graphical-bonferroni-also-gives-the-local-levels-of-gmcps-simultaneous-confidence-intervals.md)).
5. For an interval of a hypothesis that is not rejected, cut its bootstrap distribution at its local level with `PercentileInterval#atAlpha`.

## The program

The graph of graphicalMCP's shortcut-testing vignette: two doses, each with a primary hypothesis (H1, H2) and a secondary one (H3, H4). Each primary hypothesis starts with half of alpha. A rejected primary hypothesis passes half its weight to the other primary hypothesis and half to its own secondary one. A rejected secondary hypothesis passes all its weight to the primary hypothesis of the other dose. For a comparison, the program also gives the Holm adjusted p-values of the same p-values.

```ts title="graph.ts"
import {
  GraphicalBonferroni,
  Holm,
  Linear,
  PercentileInterval,
} from '@zukhruf/statistics';

// Two doses. H1 and H2 are the primary hypotheses, H3 and H4 the secondary
// ones (graphicalMCP 0.3.1, shortcut-testing vignette).
const graph = new GraphicalBonferroni({
  weights: [0.5, 0.5, 0, 0],
  transitions: [
    [0, 0.5, 0.5, 0],
    [0.5, 0, 0, 0.5],
    [0, 1, 0, 0],
    [1, 0, 0, 0],
  ],
});
const p = [0.018, 0.01, 0.105, 0.006];
const { adjusted, rejected, levels } = graph.test(p, { alpha: 0.025 });
for (const [index, value] of adjusted.entries())
  console.log(
    `H${index + 1}: p ${p[index]}, adjusted ${value}, rejected ${rejected[index]}, level ${levels[index]}`,
  );

// The same p-values with Holm, which treats the four hypotheses alike.
console.log('Holm:', new Holm().adjust(p));

// H3 is not rejected: its interval at its local level, from a bootstrap
// distribution of its effect, beside its marginal 95% interval.
const effect = [0.4, -0.2, 0.1, 0.3, 0.05, -0.1, 0.25, 0.2, 0.15, 0, 0.35, 0.1];
const percentile = new PercentileInterval({
  low: 0.025,
  high: 0.975,
  method: new Linear(),
});
const level = levels[2] ?? 0;
console.log('H3, marginal:', percentile.of(effect));
console.log(`H3, at its level ${level}:`, percentile.atAlpha(level).of(effect));
```

Output:

```
H1: p 0.018, adjusted 0.023999999999999997, rejected true, level 0
H2: p 0.01, adjusted 0.02, rejected true, level 0
H3: p 0.105, adjusted 0.105, rejected false, level 0.025
H4: p 0.006, adjusted 0.023999999999999997, rejected true, level 0
Holm: [ 0.036, 0.03, 0.105, 0.024 ]
H3, marginal: ConfidenceInterval { low: -0.17250000000000001, high: 0.38625 }
H3, at its level 0.025: ConfidenceInterval { low: -0.18625, high: 0.39312500000000006 }
```

graphicalMCP prints the same values to 3 digits: `0.024 0.020 0.105 0.024`.

## What the output shows

- **The graph rejects three hypotheses at 0.025, and Holm rejects one.** H2 has the smallest p / w: 0.01 / 0.5 = 0.02. When H2 is rejected, H1 holds 0.75 and H4 holds 0.25. H4 then has 0.006 / 0.25 = 0.024, and H1 has 0.018 / 0.75 = 0.024. Holm spreads alpha over all four hypotheses: H4 gets 0.006 · 4 = 0.024, but H2 gets 0.01 · 3 = 0.03 and H1 gets 0.018 · 2 = 0.036.
- **The adjusted p-value of H4 is the running maximum.** Each adjusted p-value is the largest p / w met so far in the sweep, so it is never below the one before it.
- **H3 holds all of alpha at the end.** H1, H2 and H4 are rejected and leave the graph, so their level is 0, and their weight has flowed to H3: its level is 0.025, the whole alpha. Its interval at that level is wider than its marginal one at 0.05. A rejected hypothesis's interval is bounded only at its null value, as gMCP's `c(mu, Inf)`; when every hypothesis is rejected, the levels are of the first graph.
- **0.023999999999999997 is not 0.024.** The weight 0.75 comes from 0.5 + 0.5 · 0.5, and 0.018 / 0.75 rounds below 0.024. graphicalMCP gives the same bits.

## Things to know

- **Read `rejected`, not `adjusted <= alpha`.** `test` rejects a hypothesis when its adjusted p-value, rounded to 10 decimals as R's `round` rounds, is at most alpha, as graphicalMCP does. The sweep carries weight over edges such as 1/3 in doubles, so an adjusted p-value that is alpha in theory can come out a few ulps above it: in the graph of `@zukhruf/evals` with 2 changes and 3 secondary scores each, P2 gets 0.05000000000048254, and graphicalMCP and `test` reject it at 0.05 ([ADR 0005](../adr/0005-graphical-bonferroni-also-gives-the-rejections-of-graphicalmcp-at-alpha.md)). `adjust` gives the adjusted p-values alone, as `Holm` does. There is no order of the sweep ([ADR 0004](../adr/0004-graphical-multiple-testing-lives-here-beside-holm-with-the-values-of-graphicalmcp.md)).
- **A tie goes to the first hypothesis.** Among the hypotheses left, the sweep takes the one with the smallest p / w, and the first one on a tie, as R's `which.min`. Another order of a tie can change the last bit of a later value.
- **A hypothesis whose weight is 0 has p / w = Infinity, also when p is 0.** Until it gets weight, its adjusted p-value is 1. graphicalMCP throws when only such hypotheses with p 0 are left, and gMCP gives them 0 ([ADR 0004](../adr/0004-graphical-multiple-testing-lives-here-beside-holm-with-the-values-of-graphicalmcp.md)).
- **The checks allow R's tolerance.** A weight, a transition or a sum within 2^-26 (about 1.49e-8, R's `all.equal`) of 0 or 1 is taken, as `graph_create` takes it. So the Holm graph of 10, whose rows of nine transitions of 1/9 add up to 1.0000000000000002, is taken.
- **The constructor keeps a copy of the graph.** A later change to the arrays changes no adjusted p-value.
- **The Holm graph gives Holm's decisions, not its bits.** The graph with weights 1/n and transitions 1/(n − 1) computes p / (1/n) and updated weights, where `Holm` computes p · (n − k + 1). The values differ by at most 4 machine epsilons, relative (`src/multiple-testing/graphical-bonferroni.test.ts`). Use `Holm` when you need statsmodels' bits.
- **A graph with sign-dependent edges is built by its caller.** `@zukhruf/evals` builds its graph from the observed signs before it calls `test` (its ADR 0013). The procedure has no notion of the direction of a rejection.

The errors are in the [README](../../README.md#errors).
