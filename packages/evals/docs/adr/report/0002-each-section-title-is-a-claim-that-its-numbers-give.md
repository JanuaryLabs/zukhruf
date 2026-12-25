# Each section title is a claim that its numbers give

Status: proposed (2026-11-27, #6108). Design for review: no code yet.

Status, 2026-11-28 (#6402): a claim of a run pair names the runs by their labels, as `TestsMoved` heads its columns with them. When the primary score is better or worse beyond chance, `Verdicts` reads "deepseek is better than haiku beyond chance on values_f1: +0.500 [+0.500, +0.500]", the change first and the baseline after "than", as the title of the context above names both runs; a claim of no difference and of an untested score names no run, since neither run is better.

Status, 2026-12-25 (#8971): `Verdicts` names both runs in each result, so the last clause of the paragraph above no longer holds, and the example of point 2 below keeps the words of its date. A page with one `Verdicts` for each change of a family had the same heading for each change with no difference: on a page of agent-backlog with four changes, three of the four headings were the same, their numbers too. The claims read "No difference of deepseek over haiku beyond chance on values_f1 (+0.011, simultaneous [-0.005, +0.027] at 95%)", with the words of `Influence` ("the difference of deepseek over haiku on values_f1"), and "values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs", with the "against" of `AllPairs`; the reason that this claim gives is not true of each untested score, a known gap (#10653). The change comes first, since the difference is the change minus the baseline. "No difference beyond chance between deepseek and haiku" is not used, since it does not say which run the sign is for. "Deepseek is neither better nor worse than haiku beyond chance" is not used, since a claim of no difference never says "better" (point 2).

## Context

`@zukhruf/mteb/report` writes each section title as a claim that comes from the numbers below it, and Ezz approved that page (#3471). A title such as "Scores" makes the reader find the answer; a title such as "DeepSeek is better than Haiku on values_recall" gives it, and the chart below shows why. Braintrust grades a comparison (improvement, regression, trade-off, tie) for the same reason.

## Decision

1. **The report computes each title from the numbers of its section.** A new run with other numbers gives other titles.
2. **A claim never says more than its numbers.** An inconclusive verdict reads "No difference beyond chance on values_recall (+4.6 [−0.6, +12.7])", never "better". A summary under its bar reads the bar it misses, with the interval.
3. **The family writes the claims of its own sections**, in its own words, from its own numbers (core ADR 0008).

## Consequences

- The tests of a section assert its claim for each case of its numbers (above, across and below a bar; better, worse and inconclusive).
