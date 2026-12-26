# Limitations

The research for event detection found these limits. They apply to this package. The numbers are the numbers of the [workspace record](../../../../docs/research/event-detection.md), which keeps the history of each round and the limits that apply to all designs (1 to 12, 15 to 17). Read a limit before you change the design, and add the result of each new round to the workspace record.

## 13. The boundary of an event has no written rule

**What happens.** Some errors are disputes about the event boundary, not scorer errors.

**Evidence.** In round #2957, a lawsuit filing and a later motion in the same case were labeled two events. Every method joined them. Two reports of one tornado outbreak, one with a death and one with "no deaths yet", were labeled one event.

**Cause.** "One event" can mean one action or one case. Data sets choose differently.

**Before you change it.** Write the boundary rule for the product before you label data: action level or case level, and how to treat updates. Use the same rule in every label set.

## 14. The input text can be incomplete or noisy

**What happens.** A short or noisy text gives a wrong lead and wrong numbers.

**Evidence.** Web extraction returned only a 97-character description for one page, and a paywall preview for another (#2952). The lead rule removes URL lines. But it measures the URL share on the sentence without spaces, so a URL in the middle of a sentence takes the rest of the sentence with it, and the rule drops the whole sentence.

**Before you change it.** An extracted article now tells which text of its page it leaves out (`omitted`) and whether the page declares that it is free to read (`free`, #2952), so read both before you trust a page's text. A page that holds only its description declares nothing, and no field tells it. A partial page is close to a headline-only report (limitation 18). Change the lead rule only with a new round: the weights learned its output.

**Round #3142 (2026-10-29).** On the reader app, every ElevenLabs post had the same lead: the rest of a banner URL, because the sentence split cut the URL at its "?", and the site promotion "Introducing Eleven v4 … our most emotive model yet." URL fragments such as `2f` and `384` gave each pair about 15 agreeing numbers. Round #3142 measured a clean body: the URLs go away before the sentence split, the numbers come from the body without URLs, and a segment that two reports of one publisher hold is in no lead and gives no number (`lead.clean` in `src/design.ts`, `src/templates.ts`). It was the best design of the round, but its exam was inconclusive, so design 3152b does not use it (limitation 23).

## 18. A headline-only report gets no join

**What happens.** Without a guard, the design puts almost all headline-only reports into a few large events. With the guard, each headline-only report is alone in its event ([ADR 0003](./adr/0003-a-headline-only-report-never-joins-another-report.md)).

**Evidence.** On the HLGD test set, B-cubed F0.5 was 0.284 against 0.819 for the baseline. Pair F0.5 was 0.100 against 0.572, with 6,326 false joins (#3132).

With the guard, the package gets B-cubed F0.5 0.787 (precision 0.983, recall 0.438) and pair F0.5 0.008 on the same set ([eval](../eval/README.md), design 3130). It makes almost no false join, and it joins almost no real pair.

**Cause.** Dataset shift: the design learned the similarity scale of title-and-lead text. Two titles get higher similarities, so too many pairs pass the threshold. A title also has few numbers, so the number features give no disagreement evidence.

**Before you change it.** A second model trained on titles, selected by the shape of the input, can give joins to headline-only reports. It needs a new round.

## 19. Late follow-up reports start a new event

**What happens.** A report that comes more than 7 publish days after its event does not join it.

**Evidence.** On the Gun Violence Corpus, 63 of the 100 false splits were more than 7 days apart. One example: an arrest reported 93 days after the shooting (#3133).

**Cause.** The shortlist and the window keep only 7 days. No date feature was trained, because only one fitting set had dates.

**Before you change it.** Get training data with dates and late follow-ups. Then learn how the date gap changes the pair score, instead of a hard 7-day limit. A longer window costs more in each clustering (limitation 21).

## 20. Look-alike occurrences close in time still join

**What happens.** Different occurrences of one kind, a few days apart, can join.

**Evidence.** Most of the 22 false joins on the Gun Violence Corpus were shootings of teenagers 6 to 7 days apart. 127 of the 510 documents mention more than one incident. The research gave each document the incident with the most labeled mentions.

**Cause.** The pair score has no place or person feature. Named entities added only 0.003 in cross-validation, under the 0.005 margin, so the design does not use them.

**Before you change it.** Test place and person agreement again on data with many look-alike occurrences. Write the rule for a report of several occurrences (limitation 13).

**Round #3152 (2026-10-27).** The round measured named entities again, with weights fitted on the training sets ([ADR 0005](./adr/0005-research-round-3152-adds-a-same-publisher-term-and-fits-the-weights-again.md)). The cross-validation objective was 0.921, against 0.932 for the chosen design. The gvc B-cubed F0.5 fell to 0.945, under the 0.948 of design 3130. The model needs 58 to 101 ms for each report. Thus the design still has no place or person feature. The same-publisher term of round #3152 makes fewer look-alike joins inside one publisher: on anthropic-outlets, the cross-validation pair precision of pairs of one publisher went from 0.166 to 0.447. On the Gun Violence Corpus, which gives no publishers, pair precision went from 0.918 to 0.961, because the round fitted the weights again. The exam result is pending.

**Live evidence from one publisher (2026-10-27).** The detector got the 297 dated posts of anthropic.com/news (May 2021 to October 2026), with EmbeddingGemma 2 through llama.cpp. It made 279 events, and 18 of them have two posts. A reading of the titles finds 5 correct events, for example a launch post and its technical post on the same day. It finds 9 false joins of different announcements on one topic a few days apart, for example "Introducing Claude Opus 4.7" and "Introducing Claude Design by Anthropic Labs" one day apart. 4 events are open to argument. That is 28% to 50% correct, against 0.918 pair precision on the Gun Violence Corpus. Every post of one publisher shares names such as "Anthropic" and "Claude", so their similarity is high, and their numbers seldom disagree. This is dataset shift (limitation 4) in a new direction: the design learned reports of external occurrences from many publishers. These titles are a reading by one person, not labeled data. The posts, the script and the result are in the context-compiler session scratchpad (`anthropic-news/`).

## 21. A clustering at production size takes seconds to minutes

**What happens.** Each new publish day clusters the whole window again. The cost grows with the square of the window size. At the volume of a news aggregator, one clustering takes about 3 minutes.

**Evidence.** Round #3130 measured 0.68 ms for each report for the grouping step, but the daily windows of the Gun Violence Corpus are small. Backlog #3131 and #3137 measured one clustering on a synthetic window: 768-dimension vectors with a shared direction, topics and events of 3 reports, through the `Collection` of `@zukhruf/embeddings` in memory, on an Apple M4 Pro with Node.js 26.

| Reports in the window | First measurement | After the faster cosine (d05b825) | With one neighbour graph of the window |
| --------------------- | ----------------- | --------------------------------- | -------------------------------------- |
| 1,001                 | 8.2 s             | 3.1 s                             | 1.0 s                                  |
| 3,500                 | 71 s              | 30 s                              | 9.6 s                                  |
| 14,000                | not measured      | not measured                      | 175 s                                  |

The events did not change: 334 events at 1,001 reports and 1,167 at 3,500, with at most 3 reports in an event. At 14,000 reports, the add of one publish day of 2,000 reports took 248 s. That time includes the clustering and one `nearest` call for each new report.

**Cause.** The clustering asks the vectors port for one neighbour graph of the window. The graph decodes each vector once, and the clustering uses the similarities of the graph for the pair scores. But the graph still compares each report with each report in its window. Thus one clustering calculates the square of the window size in similarities, and sorts all the reports of a window for each report.

**Before you change it.** Measure one clustering at the window size of the real feeds before you choose the window. A shorter window or another schedule needs a new research round ([ADR 0001](./adr/0001-the-parameters-are-frozen-by-research-round-3130.md)).

## 22. Small leaks in the cross-validation

**What happens.** The research calculated the centering mean from all fitting folds, so each fold saw a little of its own test data.

**Before you change it.** Calculate the mean inside each fold. This leak affects only centered similarity, and centered similarity lost. The design uses raw cosine.

## 23. On a real mix of publishers, most joins are false

**What happens.** The design scores well on the Gun Violence Corpus but not on the real shape of its first consumer: one company's posts and the outlets that report about that company.

**Evidence.** A live test on 2026-10-27 (zukhruf #3142) used 816 dated articles from 2026-04-01 to 2026-10-26: anthropic.com/news (83), The Decoder (331), Fortune (340), Ars Technica (52), and FT and ProPublica stories that Ars published again (10). One annotator (an AI agent) labeled each article from its title and lead, with a written boundary rule. The labels were frozen before the detector ran (`labels.json`, sha256 `7a34477b…`, 2026-10-27T10:10:59Z). They give 618 events: 100 with more than one article, and 65 ambiguous articles.

| Score                                         | Precision | Recall | F0.5  |
| --------------------------------------------- | --------- | ------ | ----- |
| Pair, all                                     | 0.303     | 0.309  | 0.305 |
| Pair, across publishers                       | 0.461     | 0.330  | 0.427 |
| Pair, inside one publisher                    | 0.153     | 0.263  | 0.167 |
| Pair, an Anthropic post with an outlet report | 0.591     | 0.364  | 0.526 |
| B-cubed, all                                  | 0.800     | 0.865  | 0.812 |

On the Gun Violence Corpus, pair precision was 0.918 and B-cubed F0.5 was 0.948. The detector made 562 events from the 816 articles. It added each publish day in a median of 81 ms.

**Cause.** These kinds of error occur:

1. **Commentary chains inside one publisher.** Newsletters and features about one company join the story of that week. Then the event grows for up to 18 days, because each day's articles join it one at a time. 227 of the 365 false pairs are inside one publisher.
2. **Different actions on one theme, days apart.** For example, the Amazon investment and the Google investment four days later.
3. **Large stories break into many events.** One export directive became 8 events.
4. **The company's own post stays apart from the outlet reports of the same launch.**
5. **Noise at the start of leads.** 127 of 331 Decoder leads start with an image credit or a widget line, and 36 Fortune leads start with a newsletter greeting (limitation 14).

**Before you change it.** Use this labeled set as fitting data in a new research round, and label a new, unseen set for the test. Options to measure:

- Discount what all the articles of one source share.
- Remove image credits and greetings with the lead rule.
- Limit how many days one event can cover.

The evidence is in the context-compiler session scratchpad, `anthropic-plus-outlets/` (README.md, labels.json, results.json, feed-results.json).

**Round #3152 (2026-10-27).** The round used this set as training data (`eval/sets/anthropic-outlets`), in 4 folds of whole events in time order, and measured the three options above ([ADR 0005](./adr/0005-research-round-3152-adds-a-same-publisher-term-and-fits-the-weights-again.md)). It chose weights fitted again with a same-publisher term. In cross-validation on this set:

| Score                         | Design 3130   | Design 3152   |
| ----------------------------- | ------------- | ------------- |
| B-cubed F0.5                  | 0.820         | 0.918         |
| Pair precision / recall       | 0.318 / 0.313 | 0.630 / 0.245 |
| Pair precision, one publisher | 0.166         | 0.447         |

On the full set, with the final weights (in-sample), the package gives pair P 0.641, R 0.257, F0.5 0.493 and B-cubed F0.5 0.919. Pair recall is lower: the design joins fewer real pairs inside one publisher (recall 0.141). A limit on the days of one event gave the best training scores, but it made gvc worse (limitation 19), so the round did not choose it. The clean lead rule gave 0.01 more B-cubed F0.5 on this set, inside the margin. A later round can measure it again. These are training scores. On unseen data, the exam set deepmind-outlets (one AI company and the outlets that report about it), design 3152b (the same weights, threshold 0.45) gave CoNLL F0.5 0.883 against 0.818 for design 3130, with pair precision 0.793 against 0.622 and pair recall 0.411 against 0.500 ([ADR 0005](./adr/0005-research-round-3152-adds-a-same-publisher-term-and-fits-the-weights-again.md)). The false joins of this limitation are fewer, not gone: about one join in five on the exam is still false.

**Round #3142 (2026-10-29).** The reader app 'What is going on' ran design 3152b on 41 AI labs and outlets. It put 19 different ElevenLabs posts into one event, 5 Together AI "X vs Y on DeepSWE" posts into one, 4 xAI "Grok 4.6 on <platform>" posts into one, and NVIDIA's Nemotron fine-tuning post into the Nemotron 3.5 Transcribe event. In the ElevenLabs pairs, the similarity (0.835) added +5.3 to the logit and 15 agreeing numbers added +3.5. The same-publisher term took away only 2.1, and the leads were the same banner and promotion (limitation 14). The round labelled these reports as a new training set, labs-outlets (745 reports, 677 events; two blind annotators agreed with CoNLL F1 0.995 on 253 reports), and froze its rule before any score (`eval/rounds/3142`, sha256 `673d03a8…`).

| Candidate                                                     | Nested CoNLL F0.5 | labs-outlets |
| ------------------------------------------------------------- | ----------------- | ------------ |
| R: design 3152b fitted again                                  | 0.798             | 0.713        |
| U: clean body (URLs before the split, numbers without URLs)   | 0.813             | 0.789        |
| T: U and the template segments of each publisher (**chosen**) | 0.827             | 0.813        |
| TI: T and a same-publisher similarity term                    | 0.825             | 0.802        |
| Design 3152b as it is, on the labs-outlets folds              |                   | 0.727        |

T beat R by +0.029 [+0.004, +0.043], and no regression set got worse. On the exam nvidia-outlets (scored one time, 2026-10-29), T gave CoNLL F0.5 0.777 against 0.774 for design 3152b: +0.003 [−0.010, +0.017], 426 blocks. The interval includes 0, so the verdict is inconclusive, and design 3152b stays. On labs-outlets (in sample), T splits the ElevenLabs posts (19 events, one pair joined) and two of the four Grok posts, and keeps Gemini 4 Carbon, Genie 4, LFM3 and Muse Spark Open. It still joins the 5 DeepSWE posts, whose leads and benchmark numbers really are alike, and the Nemotron fine-tuning post, which shares 3.5, 30b and GB300 with the launch. A pair score that sees only the lead and the numbers cannot tell two posts of one series apart. A later round needs evidence of what differs: the model names of the title, or a feature of the title alone.

## The events of the latest publish day are provisional

**What happens.** Between two clusterings, a report joins an event by online assignment. Another arrival order of the same reports can give other events until the day closes.

**Cause.** The detector clusters the window when the first report of a new publish day arrives. A quiet feed keeps the events of its last day provisional until its next report ([ADR 0002](./adr/0002-the-window-is-clustered-again-on-each-new-publish-day.md)).

## The parameters need EmbeddingGemma 2

**What happens.** With another embedding model, the similarities have another scale, and the pair scores are not correct.

**Cause.** The weights learned the similarities of EmbeddingGemma 2 (Q8_0) on the text `title: <title> | text: <title>\n<lead>` ([ADR 0001](./adr/0001-the-parameters-are-frozen-by-research-round-3130.md), [ADR 0005](./adr/0005-research-round-3152-adds-a-same-publisher-term-and-fits-the-weights-again.md)).

## A changed report is not grouped again

**What happens.** `add` skips a report whose id the detector has already. A corrected text does not change its vector, its numbers or its event.
