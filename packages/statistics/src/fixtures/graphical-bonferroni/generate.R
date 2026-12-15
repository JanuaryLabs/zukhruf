# Makes the fixture of graphical-bonferroni.golden.test.ts: the adjusted
# p-values of graph_test_shortcut of R's graphicalMCP 0.3.1 for each case,
# capped at 1, and its rejected hypotheses at the case's alpha (graphicalMCP's
# default 0.025 unless the case names another). graphicalMCP caps at
# 1 + 1e-14 after its sweep; GraphicalBonferroni caps at 1, as Holm and
# statsmodels do (ADR 0004), so the script writes pmin(adjusted_p, 1). Below 1
# the two caps give the same value.
#
# Each case also has the local level of each hypothesis, as simConfint of
# gMCP 0.8-17 (R/graphMCP.R) takes it for its simultaneous confidence
# intervals (ADR 0007): alpha times the weights of gMCP's final graph,
# getWeights(gMCP(graph, p, alpha)), or of its first graph when every
# hypothesis is rejected. gMCP rejects as graphicalMCP does in all cases but
# two, where gMCP rejects more: it rejects a p of 0 at a weight of 0 (p <= w *
# alpha), and it decides with the tolerance of all.equal, so it rejects
# 0.0500000004 at 0.05. In those two cases the level is of the graph that
# gMCP's own rejectNode makes from graphicalMCP's rejected hypotheses, in
# their order, so each level goes with the rejections of the fixture. Any
# other case where the two disagree stops the script.
#
# The cases:
# - the published examples: the shortcut-testing, introduction and
#   closed-testing vignettes, the example of the graph_test_shortcut help page,
#   and the graphs of the unit tests in tests/testthat/test-graph_test_shortcut.R;
# - the two cases of gMCP 0.8-17 inst/unitTests/runit.adjPValues.R;
# - the example graphs of graphicalMCP (R/example_graphs.R);
# - the Holm graph (bonferroni_holm) for 2 to 5 hypotheses;
# - the graphs of @zukhruf/evals ManyToOneVerdicts (its ADR 0013): k primary
#   hypotheses with 1/k each, followed by the secondary hypotheses of each;
# - adjusted p-values a few ulps above alpha, which graphicalMCP rejects
#   (round(adjusted_p, 10) <= alpha), and decimal ties of R's round(x, 10);
# - ties of p / w, where the first hypothesis goes first (which.min);
# - hypotheses with weight 0, with and without weight later;
# - seeded random graphs: random_graph of graphicalMCP, and sparse graphs with
#   weights of 0, rows that sum to less than 1, p-values of 0 and equal p-values.
#
# Each number is written with 17 significant digits, so JSON.parse reads the
# same double that R used. Never edit expected.json by hand: run this script
# again. It needs R, gMCP 0.8-17 from Nix, and graphicalMCP 0.3.1, with
# matrixStats and mvtnorm, in a user library:
#
#   R_LIBS_USER=~/.local/share/R/library nix-shell -p R rPackages.gMCP --run \
#     'Rscript packages/statistics/src/fixtures/graphical-bonferroni/generate.R'
#
# The library was made with install.packages(c("matrixStats", "mvtnorm")) from
# CRAN and install.packages("graphicalMCP_0.3.1.tar.gz", repos = NULL) from
# https://cran.r-project.org/src/contrib/Archive/graphicalMCP/. gMCP is not
# attached: its fallback and others would hide graphicalMCP's.
library(graphicalMCP)

if (packageVersion("graphicalMCP") != "0.3.1") {
  stop("This fixture is made with graphicalMCP 0.3.1, not ", packageVersion("graphicalMCP"))
}
if (packageVersion("gMCP") != "0.8.17") {
  stop("This fixture is made with gMCP 0.8-17, not ", packageVersion("gMCP"))
}

# The local levels of simConfint of gMCP 0.8-17 (R/graphMCP.R): alpha times
# the weights of the final graph, or of the first one when every hypothesis is
# rejected.
levels_of <- function(name, hypotheses, transitions, p, alpha, rejected) {
  graph <- gMCP::matrix2graph(transitions, hypotheses)
  result <- gMCP::gMCP(graph, p, alpha = alpha)
  if (all(rejected)) return(unname(gMCP::getWeights(graph)) * alpha)
  if (identical(unname(gMCP::getRejected(result)), rejected)) {
    return(unname(gMCP::getWeights(result)) * alpha)
  }
  if (!(name %in% c("evals: bootstrap p-values of 0 and 1", "alpha: 4e-10 above alpha"))) {
    stop("gMCP and graphicalMCP reject other hypotheses in \"", name, "\"")
  }
  final <- graph
  for (hypothesis in which(rejected)) {
    final <- gMCP::rejectNode(final, paste0("H", hypothesis))
  }
  unname(gMCP::getWeights(final)) * alpha
}

cases <- list()
add <- function(name, hypotheses, transitions, p, alpha = 0.025) {
  graph <- graph_create(hypotheses, transitions)
  outputs <- graph_test_shortcut(graph, p, alpha)$outputs
  rejected <- unname(outputs$rejected)
  cases[[length(cases) + 1]] <<- list(
    case = name,
    weights = unname(graph$hypotheses),
    transitions = unname(graph$transitions),
    p = p,
    adjusted = pmin(unname(outputs$adjusted_p), 1),
    alpha = alpha,
    rejected = rejected,
    levels = levels_of(
      name, unname(graph$hypotheses), unname(graph$transitions), p, alpha, rejected
    )
  )
}
add_graph <- function(name, graph, p, alpha = 0.025) {
  add(name, unname(graph$hypotheses), unname(graph$transitions), p, alpha)
}

# The published examples ------------------------------------------------------
add(
  "shortcut-testing vignette",
  c(0.5, 0.5, 0, 0),
  rbind(c(0, 0.5, 0.5, 0), c(0.5, 0, 0, 0.5), c(0, 1, 0, 0), c(1, 0, 0, 0)),
  c(0.018, 0.01, 0.105, 0.006)
)
figure_1 <- rbind(c(0, 0, 1, 0), c(0, 0, 0, 1), c(0, 1, 0, 0), c(1, 0, 0, 0))
add(
  "introduction vignette (Bretz et al. 2011, Figure 1)",
  c(0.5, 0.5, 0, 0), figure_1, c(0.01, 0.005, 0.03, 0.01)
)
add(
  "graph_test_shortcut help example (Bretz et al. 2011, Figure 1)",
  c(0.5, 0.5, 0, 0), figure_1, c(0.018, 0.01, 0.105, 0.006)
)
epsilon <- 1e-5
add(
  "closed-testing vignette, Bonferroni",
  c(0.5, 0.5, 0, 0, 0, 0),
  rbind(
    c(0, 0.5, 0.25, 0, 0.25, 0),
    c(0.5, 0, 0, 0.25, 0, 0.25),
    c(0, 0, 0, 0, 1, 0),
    c(epsilon, 0, 0, 0, 0, 1 - epsilon),
    c(0, epsilon, 1 - epsilon, 0, 0, 0),
    c(0, 0, 0, 1, 0, 0)
  ),
  c(0.015, 0.013, 0.01, 0.007, 0.1, 0.0124)
)
add(
  "unit test: adjusted p that exceeds alpha by floating point diff",
  c(.5, .5, 0, 0, 0, 0),
  rbind(
    c(0.0000, 0.5000, 0.2500, 0.0000, 0.2500, 0.0000),
    c(0.5000, 0.0000, 0.0000, 0.2500, 0.0000, 0.2500),
    c(0.0000, 0.0000, 0.0000, 0.0000, 1.0000, 0.0000),
    c(0.0001, 0.0000, 0.0000, 0.0000, 0.0000, 0.9999),
    c(0.0000, 0.0001, 0.9999, 0.0000, 0.0000, 0.0000),
    c(0.0000, 0.0000, 0.0000, 1.0000, 0.0000, 0.0000)
  ),
  c(0.001, 0.01875, 0.013, .0002, 0.03, 0.04)
)
add("unit test: weights of 0 with p-values above 0", rep(0, 3), matrix(0, 3, 3), rep(.001, 3))
add_graph("unit test: the Holm graph of 3 with p-values of 0", bonferroni_holm(3), rep(0, 3))
add_graph("unit test: fast shortcut testing matches closure testing", simple_successive_2(), c(
  3.51345772970616e-08, 7.35572350934915e-06, 3.31393509575894e-07, 1.23186608577966e-05
))

# gMCP 0.8-17, runit.adjPValues.R --------------------------------------------
add_graph("gMCP: BonferroniHolm(3)", bonferroni_holm(3), c(0.01, 0.02, 0.05))
add(
  "gMCP: parallelGatekeeping()",
  c(0.5, 0.5, 0, 0),
  rbind(c(0, 0, 0.5, 0.5), c(0, 0, 0.5, 0.5), c(0, 0, 0, 1), c(0, 0, 1, 0)),
  c(0.01, 0.01, 0.03, 0.04)
)

# The example graphs of graphicalMCP -----------------------------------------
add_graph("huque_etal()", huque_etal(), c(0.02, 0.01, 0.03, 0.004))
add_graph("fallback(0.5, 0.3, 0.2)", fallback(c(0.5, 0.3, 0.2)), c(0.03, 0.01, 0.009))
add_graph("fallback_improved_1(0.5, 0.3, 0.2)", fallback_improved_1(c(0.5, 0.3, 0.2)), c(0.04, 0.012, 0.004))
add_graph("fixed_sequence(4)", fixed_sequence(4), c(0.01, 0.02, 0.2, 0.001))
add_graph("simple_successive_1()", simple_successive_1(), c(0.012, 0.02, 0.006, 0.03))
add_graph("simple_successive_2()", simple_successive_2(), c(0.03, 0.01, 0.002, 0.015))
add_graph(
  "two_doses_two_primary_two_secondary()",
  two_doses_two_primary_two_secondary(), c(0.015, 0.013, 0.01, 0.007, 0.1, 0.0124)
)
add_graph(
  "three_doses_two_primary_two_secondary()",
  three_doses_two_primary_two_secondary(), c(0.01, 0.02, 0.008, 0.03, 0.004, 0.005, 0.2, 0.015, 0.012)
)
add_graph("bonferroni(4), no edges", bonferroni(4), c(0.01, 0.02, 0.005, 0.3))

# The Holm graph for 2 to 5 hypotheses ---------------------------------------
holm_p <- list(
  c(0.04, 0.001, 0.03, 0.2, 0.01),
  c(0.6, 0.4, 0.9, 0.35, 0.7),
  c(0.01, 0.012, 0.3, 0.0125, 0.02),
  c(0.98, 1, 0, 0, 0.044)
)
for (k in 2:5) {
  for (i in seq_along(holm_p)) {
    add_graph(sprintf("bonferroni_holm(%d), p-values %d", k, i), bonferroni_holm(k), holm_p[[i]][seq_len(k)])
  }
}

# The graphs of @zukhruf/evals ManyToOneVerdicts -----------------------------
# Each change has a primary hypothesis followed by its m secondary hypotheses.
# A primary hypothesis holds 1/k. It passes 1/m to each of its secondary
# hypotheses, or 1/(k - 1) to each other primary hypothesis when m = 0 or when
# its change is worse (rule (c)). Each secondary hypothesis but the last passes
# 1/(m - 1) to each other one; the last passes (1 - eps)/(m - 1) to each other
# one and eps/(k - 1) to each other primary hypothesis, or 1/(k - 1) when m = 1.
evals_graph <- function(m, worse = rep(FALSE, length(m)), eps = 2^-20) {
  k <- length(m)
  n <- k + sum(m)
  first <- cumsum(c(1, head(m + 1, -1)))
  primaries <- first
  hypotheses <- rep(0, n)
  hypotheses[primaries] <- 1 / k
  transitions <- matrix(0, n, n)
  for (c in seq_len(k)) {
    own <- if (m[[c]] > 0) first[[c]] + seq_len(m[[c]]) else integer(0)
    others <- primaries[-c]
    if (m[[c]] == 0 || worse[[c]]) {
      if (k > 1) transitions[first[[c]], others] <- 1 / (k - 1)
    } else {
      transitions[first[[c]], own] <- 1 / m[[c]]
    }
    for (s in own) {
      siblings <- setdiff(own, s)
      last <- s == own[[length(own)]]
      if (length(siblings) > 0) {
        transitions[s, siblings] <- if (last && k > 1) (1 - eps) / (m[[c]] - 1) else 1 / (m[[c]] - 1)
      }
      if (last && k > 1) {
        transitions[s, others] <- (if (m[[c]] == 1) 1 else eps) / (k - 1)
      }
    }
  }
  list(hypotheses = hypotheses, transitions = transitions)
}
add_evals <- function(name, m, p, worse = rep(FALSE, length(m)), alpha = 0.025) {
  g <- evals_graph(m, worse)
  add(name, g$hypotheses, g$transitions, p, alpha)
}
add_evals("evals: 3 changes, no secondary scores", c(0, 0, 0), c(0.01, 0.03, 0.02))
add_evals("evals: 1 change, 2 secondary scores", c(2), c(0.01, 0.02, 0.03))
add_evals("evals: 2 changes, 1 secondary score each", c(1, 1), c(0.01, 0.004, 0.03, 0.02))
add_evals(
  "evals: 2 changes, 2 secondary scores each",
  c(2, 2), c(0.01, 0.02, 0.015, 0.03, 0.001, 0.04)
)
add_evals(
  "evals: 3 changes, 0, 1 and 3 secondary scores",
  c(0, 1, 3), c(0.02, 0.01, 0.005, 0.015, 0.03, 0.012, 0.2)
)
add_evals(
  "evals: 3 changes, the second one worse (rule (c))",
  c(2, 2, 2), c(0.004, 0.0001, 0.02, 0.01, 0.002, 0.003, 0.03, 0.04, 0.006),
  worse = c(FALSE, TRUE, FALSE)
)
add_evals(
  "evals: bootstrap p-values of 0 and 1",
  c(2, 2), c(0, 0, 0.02, 1, 0, 0)
)

# Adjusted p-values at alpha ----------------------------------------------------
# zukhruf #7746: the weight that comes back to P2 over the 1/3 edges is a few
# ulps below 1/2, so its adjusted p-value is 0.05000000000048254, and
# graphicalMCP rejects it at 0.05.
add_evals(
  "alpha: 2 changes, 3 secondary scores each, P2 a few ulps above alpha (#7746)",
  c(3, 3), c(0.01, 0.001, 0.001, 0.001, 0.05, 0.5, 0.5, 0.5),
  alpha = 0.05
)
add_graph("alpha: the Holm graph of 2, an adjusted p-value of alpha", bonferroni_holm(2), c(0.025, 0.04), alpha = 0.05)
# 0.0500000004 rounds to itself at 10 decimals, so it is not rejected at 0.05;
# at 9 decimals it would round to 0.05.
add("alpha: 4e-10 above alpha", 1, matrix(0, 1, 1), 0.0500000004, alpha = 0.05)
# The doubles 0.05000000005 and 0.025000000049999999 are decimal ties at the
# 11th digit that R's round(x, 10) takes down (to the even 10th digit), where
# round(x * 1e10) / 1e10 would take them up, above alpha.
add("alpha: a decimal tie above 0.05", 1, matrix(0, 1, 1), 0.05000000005, alpha = 0.05)
add("alpha: a decimal tie above 0.025", 1, matrix(0, 1, 1), 0.025000000049999999, alpha = 0.025)
add("alpha: 0", c(0.5, 0.5), rbind(c(0, 1), c(1, 0)), c(0, 0.01), alpha = 0)
# graphicalMCP decides before it caps the adjusted p-values: at alpha 1, an
# adjusted p-value of 1 is rejected and one of 2 (p 1, weight 1/2) is not.
add("alpha: 1, an adjusted p-value of 1", 1, matrix(0, 1, 1), 1, alpha = 1)
add("alpha: 1, adjusted p-values above 1 before the cap", c(0.5, 0.5), rbind(c(0, 1), c(1, 0)), c(1, 0.6), alpha = 1)

# Ties of p / w ----------------------------------------------------------------
add_graph("ties: the Holm graph of 4, equal p-values", bonferroni_holm(4), c(0.01, 0.01, 0.01, 0.01))
add(
  "ties: equal p / w with different weights",
  c(0.5, 0.25, 0.25),
  rbind(c(0, 0.5, 0.5), c(0, 0, 1), c(1, 0, 0)),
  c(0.02, 0.01, 0.01)
)
add(
  "ties: two hypotheses tie, and each passes weight to another one",
  c(0.4, 0.4, 0.2, 0),
  rbind(c(0, 0, 0, 1), c(0, 0, 1, 0), c(0.5, 0.5, 0, 0), c(0, 1, 0, 0)),
  c(0.01, 0.01, 0.03, 0.012)
)
# H1 and H2 tie at p / w = 0.043478260869565216. Deleting H1 first gives H4
# the adjusted p-value 0.2554034163765172; deleting H2 first would give
# 0.25540341637651726, one bit apart.
add(
  "ties: the order of the tie changes the last bit of a later value",
  c(0.23, 0.06, 0.34, 0.37),
  rbind(
    c(0, 0.29, 0.39, 0.31),
    c(0.59, 0, 0.13, 0.26),
    c(0.74, 0.03, 0, 0.22),
    c(0.26, 0.37, 0.36, 0)
  ),
  c(0.01, 0.002608695652173913, 0.88, 0.13)
)

# Weights of 0 -----------------------------------------------------------------
add(
  "weight 0: a hypothesis that never gets weight",
  c(0.5, 0.5, 0), matrix(0, 3, 3), c(0.01, 0.02, 0.001)
)
add(
  "weight 0: a hypothesis with p 0 that gets weight later",
  c(1, 0, 0), rbind(c(0, 1, 0), c(0, 0, 1), c(0, 0, 0)), c(0.01, 0, 0.3)
)
add(
  "weight 0: a hypothesis that gets weight only after another one is rejected",
  c(0.5, 0.5, 0, 0),
  rbind(c(0, 0, 1, 0), c(0, 0, 0, 0), c(0, 0, 0, 1), c(0, 0, 0, 0)),
  c(0.03, 0.01, 0.02, 0.001)
)
add(
  "weight 0: weights that sum to less than 1",
  c(0.3, 0.2, 0), rbind(c(0, 0.5, 0.5), c(0, 0, 0), c(0, 0, 0)), c(0.01, 0.2, 0.02)
)

# Seeded random graphs ---------------------------------------------------------
RNGkind("Mersenne-Twister", "Inversion", "Rejection")
set.seed(7746)
for (i in 1:10) {
  n <- sample(2:8, 1)
  p <- pnorm(rnorm(n, 2), lower.tail = FALSE)
  add_graph(sprintf("random_graph %d (n = %d)", i, n), random_graph(n), p)
}
for (i in 1:30) {
  n <- sample(2:8, 1)
  weights <- runif(n) * rbinom(n, 1, 0.7)
  if (sum(weights) == 0) weights[[1]] <- 1
  weights <- weights / sum(weights) * sample(c(1, 1, 0.9), 1)
  transitions <- matrix(runif(n * n) * rbinom(n * n, 1, 0.6), n)
  diag(transitions) <- 0
  sums <- rowSums(transitions)
  scale <- ifelse(sums > 0, sample(c(1, 1, 0.8), n, replace = TRUE) / sums, 0)
  transitions <- transitions * scale
  p <- runif(n) * sample(c(0.05, 0.2, 1), 1)
  if (n > 2 && runif(1) < 0.3) p[[2]] <- p[[1]]
  if (runif(1) < 0.2) p[[which.max(weights)]] <- 0
  add(sprintf("sparse random graph %d (n = %d)", i, n), weights, transitions, p)
}

# The JSON ---------------------------------------------------------------------
number <- function(x) sprintf("%.17g", x)
vector_json <- function(x) paste0("[", paste(number(x), collapse = ", "), "]")
matrix_json <- function(x) {
  paste0("[", paste(apply(x, 1, vector_json), collapse = ", "), "]")
}
string_json <- function(x) paste0("\"", gsub("\"", "\\\\\"", x), "\"")
case_json <- function(case) {
  paste0(
    "  {\n",
    "   \"case\": ", string_json(case$case), ",\n",
    "   \"weights\": ", vector_json(case$weights), ",\n",
    "   \"transitions\": ", matrix_json(case$transitions), ",\n",
    "   \"p\": ", vector_json(case$p), ",\n",
    "   \"adjusted\": ", vector_json(case$adjusted), ",\n",
    "   \"alpha\": ", number(case$alpha), ",\n",
    "   \"rejected\": [", paste(tolower(case$rejected), collapse = ", "), "],\n",
    "   \"levels\": ", vector_json(case$levels), "\n",
    "  }"
  )
}
script <- sub("^--file=", "", grep("^--file=", commandArgs(FALSE), value = TRUE))
out <- file.path(dirname(normalizePath(script)), "expected.json")
writeLines(
  c(
    "{",
    paste0(
      " \"generator\": ",
      string_json(sprintf(
        "graphicalMCP %s, gMCP %s, %s",
        packageVersion("graphicalMCP"), packageVersion("gMCP"), R.version.string
      )),
      ","
    ),
    " \"cases\": [",
    paste(vapply(cases, case_json, character(1)), collapse = ",\n"),
    " ]",
    "}"
  ),
  out
)
message(length(cases), " graph cases")
