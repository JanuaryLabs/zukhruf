# Relevance filtering

A reader wants the new articles of a feed that are about an interest, and not the others. This package ranks the articles of a stream for one interest of the reader, the best first. A scorer gives a probability for each article, and a threshold that the host chooses turns the probabilities into a yes or no.

## Language

**Interest**:
What the reader wants to read, said in one sentence, the description. The host keeps its interests and makes one scorer for each. TREC calls an interest a profile.
_Avoid_: Topic, query, filter, profile (for the package's input)

**Description**:
One sentence that says what the reader wants to read, for example "Cybersecurity: attacks, breaches, vulnerabilities and the tools that stop them."
_Avoid_: Query, prompt

**Scorer**:
A method that gives the probability of each article of a stream for the one interest it was made for, and the ranking. The package has a decision scorer, a similarity scorer and a keyword scorer. The host decides when a scorer runs, and gives each score a signal that stops it.
_Avoid_: Filter, classifier, judge

**Scores**:
What a scorer gives for one stream: the ranking and the probability of each article.
_Avoid_: Filter, result

**Decision model**:
A model that answers a typed question about a text with a calibrated probability, for example Liquid AI's d1-2B. The decision scorer asks it, through the AI SDK, if the main subject of the article is the description.
_Avoid_: LLM, judge, classifier

**Batching decision model**:
A decision model wrapped with `decisionBatchingMiddleware` of `@zukhruf/model-middleware`, through its `wrapDecisionModel`. The calls that reach it in one turn of the event loop, about the same text, go to the wrapped model as one call with all their questions, and each caller gets its own answers. The scorers of several interests then share one call for each article. The standard term is request batching (Facebook's DataLoader). The host puts `decisionRateLimitMiddleware` after it, so the limit of the server counts the merged calls.
_Avoid_: Coalescing decision model (request coalescing joins the callers of the same key to one outcome), batcher, router, cache

**Description vector**:
The vector of the description from the embedding model of the stored articles, made with the prompt that the model uses for a query. The host makes it for the similarity scorer and the keyword scorer.
_Avoid_: Query embedding, profile vector

**Vectors**:
The port to the vectors of the articles (`Vectors`). It gives the similarity of a vector to each article published in a publish range (`query`), and the stored unit vector of each id (`fetch`). The similarity scorer and the keyword scorer read it. The `Collection` of `@zukhruf/embeddings` has this shape.
_Avoid_: Vector store, index, collection (for the port)

**Keyword**:
A word or a part of a word that the reader types. It matches at the start of a word, in any case. A regular expression can also be a keyword.
_Avoid_: Tag, term

**Cold start**:
The ranking of an interest that has no yes answer yet, which the keyword scorer gives: the articles that match a keyword come first, the newest first, and then the other articles by similarity (ADR 0002).
_Avoid_: Fallback, bootstrap

**Answer**:
The yes (relevant) or no (not relevant) of the reader for one article that the reader saw, with the text of that article.
_Avoid_: Label (for the reader's answer), feedback, rating

**Taught answers**:
The answers of an interest with at least one yes, which the similarity scorer learns from. `TaughtAnswers.parse` gives none when no answer is a yes.
_Avoid_: Training set, examples

**Taught article**:
An article of the taught answers, with its id and its text (`Taught`). The similarity scorer reads the vector of each taught article from the vectors, so each taught article must be in them.
_Avoid_: Training example, labelled article

**Stream**:
The articles that a scorer scores, by id, for example the new articles of the feed since the last time. It can be empty. The similarity scorer fits its calibration on the similarities of the stream.
_Avoid_: Feed (for the articles to score), batch, corpus

**Publish range**:
A range of publish dates, from `from` to `to`, the edges included, for example one day (`PublishRange`). The similarity scorer and the keyword scorer query the vectors for the publish range of the stream, and `Scores.ranked` gives only the articles of a publish range.
_Avoid_: Date range, window, period

**Similarity**:
The cosine of the vector of an article and the description vector.
_Avoid_: Score (for the cosine), distance

**Calibration**:
The step that makes a similarity a probability. The similarity scorer fits a binormal model on the stream and the taught similarities. When that fit cannot hold, it uses Platt's method on the taught similarities.
_Avoid_: Normalisation, scaling

**Binormal model**:
Two normal distributions of the similarities: one for the relevant articles and one for the others, with the share of relevant articles. The standard term is a score-distribution model (Manmatha et al. 2001; Arampatzis and van Hameren 2001).
_Avoid_: Mixture (alone), Gaussian

**Keyword evidence**:
The change of the probability of an article when it matches a keyword, or does not match, as naive Bayes computes it.
_Avoid_: Boost, bonus

**Probability**:
The chance, from 0 to 1, that an article is relevant to the interest. The similarity scorer calibrates it on the answers, and a decision model gives it. The keyword scorer gives 1 for a keyword match and 0 for the others, and that probability is not calibrated.
_Avoid_: Confidence, score

**Ranking**:
The articles of the stream, the best first. The reader shows the best N of each day. The standard term is routing (TREC).
_Avoid_: Sort, feed (for the ranking), score list

**Threshold**:
A rule that gives the lowest probability to accept. An expected-F threshold maximises the expected F-beta of the stream. An expected-utility threshold accepts when the expected cost of a miss is at least the expected cost of a false alarm.
_Avoid_: Cut-off, limit

**Accepted article**:
An article that a threshold accepts. The accepted articles come in the order of the ranking.
_Avoid_: Match, hit, positive
