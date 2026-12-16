# Search space

The configurations an experiment may try, and the designs that choose which of them to run. The words below have one meaning each in the documents of this package.

## Language

**Search space**:
All the configurations that an experiment may try, declared as factors and their levels. Source: Google Vizier `SearchSpace`; Bergstra & Bengio, "Random Search for Hyper-Parameter Optimization", JMLR 2012.

**Factor**:
One setting that changes between configurations, such as the reranker. Source: Design of experiments (Montgomery, _Design and Analysis of Experiments_).

**Level**:
One value that a factor may take, with its source. Source: Design of experiments.

**Source**:
Why a level, a range or a ban is in the space: a document, a code line, or the default of a leading tool. A level, a range or a ban with no source cannot be declared. Source: This package's own term (Ezz's rule "garbage in, garbage out", 2026-12-07).

**Ban**:
A combination of values that cannot run, declared as `{ when, source }`; a configuration that holds every factor of `when` with an accepted value is not in the space. Source: ConfigSpace `ForbiddenAndConjunction` (forbidden clause).

**Clause**:
What one factor of a ban accepts: a list of its levels' values for a factor of levels; a list of numbers or bounds `{ gt, gte, lt, lte }` for a range with a step or an `int` range; bounds only for a continuous range. Source: ConfigSpace `ForbiddenInClause`, `ForbiddenGreaterThanClause`.

**Hole**:
A grid index whose values a ban forbids; the grid skips it, and `at(i)` on it throws. Source: This package's own.

**Conditional factor**:
A factor that a level owns, so it exists only in configurations that choose that level. Source: Google Vizier: child parameters of a parent value.

**Range**:
A numeric factor declared by its bounds, `low` to `high`, both included, with one source; `int` or `float`. Source: Optuna `FloatDistribution` / `IntDistribution`; ConfigSpace `UniformFloatHyperparameter`.

**Step**:
The distance between two values of a range, as `step`; a range with a step holds `low`, `low + step`, …, `high`. Source: Optuna `step`; Ray Tune and Hyperopt `q`.

**Log scale**:
A range drawn evenly in `log(value)`, as `log: true`, so each decade gets as many draws; an `int` range rounds the draw, as Optuna does. Source: Optuna `log`; Vizier `ScaleType.LOG`.

**Continuous range**:
A `float` range with no step: it has no list of values, so the space's size is `infinite` and the grid refuses it. Source: ConfigSpace `estimate_size` (`inf`); Vizier `num_feasible_values`.

**Configuration**:
One combination of levels: one value for each factor that exists under the chosen levels. Source: Bergstra & Bengio 2012 ("hyper-parameter configuration"); design of experiments: treatment combination.

**Configuration id**:
The SHA-256 of a configuration's values as canonical JSON. Source: This package's own.

**Size**:
How many configurations the space holds, as `space.size`. Its kind is `exact` (a count), `atMost` (a count that includes the holes that bans make) or `infinite` (a continuous range). The count is a `bigint`, exact at any size. Source: scikit-learn `len(ParameterGrid)`; ConfigSpace `estimate_size`.

**Design**:
A plan that chooses which configurations of the space to run. Each design is a function of the space: `grid`, `sample`, `coveringArray`, `fractional`, `responseSurface` and `screening`; `neighbourhood` also takes a chosen configuration. Source: Design of experiments (Montgomery); OSS Vizier designers; ConfigSpace `generate_grid`.

**Grid**:
The full factorial design, `grid(space)`: every configuration of the space, in index order. Source: scikit-learn `ParameterGrid`; design of experiments: full factorial design.

**Index**:
The position of a configuration in the grid, from 0 to `length` − 1. A configuration has no index of its own. Source: scikit-learn `ParameterGrid[i]`.

**Sample**:
The random design, `sample(space, n, random)`: configurations drawn level by level, each level of a factor with equal chance, without repeats; it lists the grid only when the draws stall and the grid has at most 200,000 indices. Source: scikit-learn `ParameterSampler`; ConfigSpace `sample_configuration`.

**Covering array**:
A design, `coveringArray(space, { strength })`: configurations in which every combination of `strength` levels that a legal configuration can hold appears at least once. Source: Kuhn, Kacker & Lei, _Introduction to Combinatorial Testing_, 2013; NIST ACTS; PICT; covertable.

**Strength (t)**:
How many factors each combination of a covering array holds; 2 is pairwise, and 1 puts each level in at least one configuration. Source: Kuhn, Kacker & Lei 2013 ("t-way"); PICT `/o:t`; covertable `strength`.

**Fractional factorial design**:
A design that runs a balanced part of the grid, so the main effect of each factor can still be estimated. Here it is `fractional(space, { reduction })`. Source: Montgomery, _Design and Analysis of Experiments_; FrF2; DoE.base; pyDOE3.

**Generalized subset design (GSD)**:
A fractional factorial design for factors with any number of levels. It splits the grid into `reduction` balanced subsets; `fractional` takes the first one. Source: Surowiec et al., _Analytical Chemistry_ 2017; pyDOE3 `gsd`.

**Reduction**:
How many parts a generalized subset design splits the grid into. The design runs about `1 / reduction` of each branch. A whole number of at least 2. Source: pyDOE3 `gsd(levels, reduction)`.

**Branch**:
One choice of level for each factor that owns factors. Inside a branch, the space is flat, and `fractional` takes a subset of each branch. Source: This package's own term (ADR 0011).

**Screening design**:
A design that finds which factors change the response at all, in few runs: a balanced array in which each pair of factors is crossed as evenly as the run size allows. Here it is `screening(space, { random, runs })`, a main-effects screening design built in each branch; a range takes its `low` and `high`. Source: JMP Main Effects Screening Design (Lekivetz et al. 2015); Plackett & Burman, _Biometrika_ 1946.

**Run size**:
How many runs a design holds, N. For a screening design, the smallest multiple of every pair's product of level counts that is at least 1 + Σ(Lᵢ − 1), the number of main-effect parameters; when that is more than twice the parameters, the smallest multiple of the level counts that is. Source: DoE.base `oa_feasible`; JMP run size (Minimum, Default).

**Balance**:
Each level of a factor appears equally often in a design, N / L times. A screening design is balanced unless bans leave no balanced array at its run size; a ban can cost a fractional design its balance. Source: Montgomery, _Design and Analysis of Experiments_; Xu, _Technometrics_ 2002.

**Orthogonal array**:
An array of N rows in which every pair of columns holds every pair of levels equally often (strength 2), so each main effect is estimated apart from the others. OA(N, s₁^k₁ s₂^k₂ …) names its run size and level counts. Source: Hedayat, Sloane & Stufken, _Orthogonal Arrays_, 1999; DoE.base `oa.design`.

**J2**:
How alike the rows of an array are: the sum over pairs of rows of the squared number of columns in which they match. For balanced columns it is lowest, at a bound known in closed form, exactly when the array is an orthogonal array; `screening` lowers it one column at a time. Source: Xu, "An Algorithm for Constructing Orthogonal and Nearly-Orthogonal Arrays With Mixed Levels and Small Runs", _Technometrics_ 2002.

**D-optimal design**:
The N rows of a candidate set that maximise det(XᵀX) of the model matrix, so the joint variance of the estimates is smallest. `screening` picks one from the rows the bans allow when they leave no balanced array at its run size, by Fedorov's exchange. Source: Fedorov, _Theory of Optimal Experiments_, 1972; AlgDesign `optFederov`; JMP Custom Design; SAS PROC OPTEX.

**Estimable**:
A main effect is estimable on a set of rows when the model matrix on those rows has full column rank. Bans that leave two factors always equal leave both inestimable at any run size, and `screening` throws. Source: JMP Custom Design (Estimability); AlgDesign `optFederov` ("Singular design.").

**Response-surface design**:
A design that runs a few points of each range, enough to fit a quadratic model of the response and find its peak. Here it is `responseSurface(space, { design })`. Source: Box & Wilson, "On the Experimental Attainment of Optimum Conditions", JRSS B 1951; rsm; pyDOE3.

**Central composite design (face-centred)**:
A response-surface design of the 2^k corners, 2k star points and centre points. In the face-centred form (CCF), the star points are on the faces of the cube, so each factor has 3 levels and all points are inside the range. Here it is `design: 'face-centered'`, with one centre point. Source: Box & Wilson 1951; rsm `ccd`; pyDOE3 `ccdesign(n, face = "ccf")`.

**Box-Behnken design**:
A response-surface design that takes each pair of factors at ±1 with the other factors at 0, plus centre points. It has no corners. It needs at least 3 factors. Here it is `design: 'box-behnken'`, with one centre point. Source: Box & Behnken, "Some New Three Level Designs for the Study of Quantitative Variables", _Technometrics_ 1960; rsm `bbd`; pyDOE3 `bbdesign`.

**Coded value**:
The position of a point in a range on the scale −1, 0, +1: −1 is `low`, +1 is `high` and 0 is the middle (the geometric middle when the range has `log`). Source: Box & Wilson 1951; rsm `coded.data`.

**Centre point**:
The point where every range is at its coded value 0. rsm and pyDOE3 repeat it 4 times to estimate pure error; here it runs once, and `runs(…, { repeats })` repeats it. Source: Box & Wilson 1951; rsm `ccd(n0)`; pyDOE3 `ccdesign(center)`.

**Neighbourhood**:
The configurations that change one factor of a given configuration: a factor of levels takes each of its other levels, a range with a step takes the step below and the step above. Here it is `neighbourhood(space, configuration)`, used to ask whether a single change to a winner does better. Source: ConfigSpace `get_one_exchange_neighbourhood` (one-exchange neighbourhood); Dakota `centered_parameter_study`.

**Run**:
One measurement of one configuration, as an item of `runs(configurations, options)`. Source: Design of experiments (Montgomery); FrF2 `run.no`.

**Run order**:
The position of a run in the list to carry out, as `run.order`, from 0. Source: Montgomery: run order; FrF2 `run.no`.

**Standard order**:
The position of a run's configuration in the design's output, as `run.standardOrder`, from 0. Source: Montgomery: standard order; FrF2 `run.no.in.std.order`.

**Replicate**:
One pass through the whole design, shuffled on its own, as `run.replicate`, from 0. Source: Montgomery: replication; FrF2 `replications`.

**Repeat**:
One measurement of a run, taken back to back with the others, as `run.repeat`, from 0. Source: Montgomery: repeated measures; FrF2 `repeat.only`.

**Block**:
A group of runs with one fixed condition, such as one machine or one day. Each block runs every configuration, in its own random order. Source: Montgomery: randomized complete block design; FrF2 `blocks`, `bbreps`.

**Response**:
The number that a run measures for one configuration, such as recall or latency. Source: Design of experiments (Montgomery).

**Main effect**:
How far one level of a factor moves the response from the mean, with the other factors averaged over. Here it is `mainEffects(space, responses)` from `@zukhruf/search-space/analysis`, one model per branch. In a balanced orthogonal array it is the level's mean less the grand mean. Source: Montgomery; FrF2 and DoE.base `MEPlot`; Ax `marginal_effects`.

**Sum coding**:
The coding of a factor of L levels as L − 1 columns: +1 for its level, −1 for the reference level and 0 otherwise, so the intercept is the mean of the level means and each effect a departure from it; the reference level's effect is −Σ of the others. Also called deviation or effect coding. Source: statsmodels `C(x, Sum)`; R `contr.sum`.

**Parameter sweep**:
A run of every configuration of the grid, with the response of each; design of experiments calls it an optimization experiment. Source: Montgomery; scikit-learn `GridSearchCV`.

**Combinatorial testing**:
Tests made from combinations of levels, each checked against an invariant, because bugs hide in the interactions of options. Source: NIST; Kuhn, Kacker & Lei, _Introduction to Combinatorial Testing_, 2013.

**Fault injection**:
Tests that put faults in the conditions of a run and check that a steady state holds. Source: Principles of Chaos Engineering (principlesofchaos.org).

**Noise factor**:
A factor that the code does not control in production, such as a slow or broken network. Source: Taguchi, robust parameter design.
