# Documentation

Start with the [project README](../README.md). The glossary is in [CONTEXT.md](../CONTEXT.md).

## Concepts

- [Design of experiments](./design-of-experiments.md): the method behind the package.

## Recipes

1. [Tune settings with a parameter sweep](./recipes/tune-settings-with-a-parameter-sweep.md)
2. [Generate combinatorial tests for test.each](./recipes/combinatorial-testing-with-test-each.md)
3. [Inject faults across a grid](./recipes/inject-faults-across-a-grid.md)

## Architecture decision records

1. [A search space is declared as data, so its size, grid and sample need no trial](./adr/0001-a-search-space-is-declared-as-data-so-its-size-grid-and-sample-need-no-trial.md)
2. [A conditional factor lives on the level that enables it](./adr/0002-a-conditional-factor-lives-on-the-level-that-enables-it.md)
3. [Every level names the source that put it in the space](./adr/0003-every-level-names-the-source-that-put-it-in-the-space.md)
4. [The grid is ordered by declaration and decoded by index](./adr/0004-the-grid-is-ordered-by-declaration-and-decoded-by-index.md)
5. [A configuration is named by the hash of its values](./adr/0005-a-configuration-is-named-by-the-hash-of-its-values.md)
6. [The space says what is legal; a design chooses what to run](./adr/0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md)
7. [A numeric factor may be a range](./adr/0007-a-numeric-factor-may-be-a-range.md)
8. [A ban forbids a combination of values](./adr/0008-a-ban-forbids-a-combination-of-values.md)
9. [A covering array covers every t-way combination in few configurations](./adr/0009-a-covering-array-covers-every-t-way-combination-in-few-configurations.md)
10. [Runs put a design in a random order, with replicates, repeats and blocks](./adr/0010-runs-put-a-design-in-a-random-order-with-replicates-repeats-and-blocks.md)
11. [A fractional design is a generalized subset of each branch](./adr/0011-a-fractional-design-is-a-generalized-subset-of-each-branch.md)
12. [A response-surface design runs the corners, faces and centre of each range](./adr/0012-a-response-surface-design-runs-the-corners-faces-and-centre-of-each-range.md)
13. [A screening design is a balanced strength-2 array, built by search in each branch](./adr/0013-a-screening-design-is-a-balanced-strength-2-array-built-by-search-per-branch.md)
14. [A neighbourhood design changes one factor of a chosen configuration at a time](./adr/0014-a-neighbourhood-design-changes-one-factor-of-a-chosen-configuration.md)
15. [Main effects are estimated in the package's analysis module](./adr/0015-main-effects-are-estimated-in-the-package-analysis-module.md)

## Copied code

- [Code that is in two places](./copied-code.md): each copy, what is the same, and what differs.
