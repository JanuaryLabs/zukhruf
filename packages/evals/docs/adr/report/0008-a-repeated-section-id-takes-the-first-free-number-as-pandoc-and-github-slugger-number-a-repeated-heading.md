# A repeated section id takes the first free number, as pandoc and github-slugger number a repeated heading

Status: accepted (2026-12-10, #7794). Built in `src/report/html-renderer.ts`.

Decision-makers: the zukhruf implementer session of #7794 decided the rule from the source of pandoc and github-slugger below; the main session reviews it.

## Context

`HtmlRenderer` writes each section as `<section class="section" id="…">`, and the id is the section's `id`. A building block fixes its id by its kind: every `Verdicts` is `verdicts`, every `Summary` is `summary`. Since 0.8.418 a host renders one `Verdicts` for each change of a `ManyToOneVerdicts` family, so a page of three changes held `id="verdicts"` three times. HTML requires each id of a document to be unique. A link to `#verdicts` and `getElementById('verdicts')` find the first section only. The page also holds `id="tip"` on its tooltip, and its script finds the tooltip with `getElementById('tip')`. The sections come before the tooltip, so a section whose id is `tip` would take the tooltip's place in that call.

`MarkdownRenderer` writes no id, and no part of a page links to a section, so the HTML ids are the only place where the defect shows.

Two leaders give a heading a unique id when its text repeats:

- **pandoc** (`src/Text/Pandoc/Shared.hs`, `uniqueIdent`): when the base id is in the set of ids the document already uses, it takes the first `base-n` for n from 1 that is not in that set. The first heading keeps the base id.
- **github-slugger** 2.0.0 (`index.js`, `BananaSlug#slug`), which gives the heading ids that GitHub gives and which Docusaurus wraps (`packages/docusaurus-utils/src/slugger.ts`, `createSlugger`): it keeps one count for each base slug and appends `-1`, `-2`, … while the result is already taken. Every slug it gives, a numbered one too, counts as taken.

Both give the same ids for the same input: `a`, `a`, `a` become `a`, `a-1`, `a-2`, and `a`, `a-1`, `a` become `a`, `a-1`, `a-2`.

## Decision

1. **The renderer makes each id unique, with pandoc's rule.** The first section with an id keeps it. A later section with that id takes the first of `id-1`, `id-2`, … that the page does not hold yet. Every id the page writes counts as taken, a numbered one too.
2. **The tooltip's `tip` is taken before any section.** A section with the id `tip` becomes `tip-1`, and the script finds the tooltip.
3. **`Section` keeps one `id`.** The renderer derives the unique id from the order of the sections, so a building block and a host give no new option. A page with no repeated id, and no section named `tip`, renders as it did, byte for byte.
4. **The Markdown page is unchanged.** It writes no id, so it has nothing to number.

## Considered Options

- **The caller gives the id**, such as `new Verdicts(pair, { verdicts, id })`. Every building block would take an option that only matters when a page holds its kind twice, and a host that forgets it still writes a repeated id. The renderer can derive the id, so the option adds a state that can be wrong.
- **A building block derives its id from its input**, such as `verdicts-deepseek`. A run id is free text, so it would need a slug rule, and a page of two sections with one input still repeats the id. It also changes the id of every existing page.
- **github-slugger as a dependency.** It slugifies text, which a section id is not, and its number rule is the five lines that point 1 writes. `@zukhruf/evals` is in the base layer, so it takes no dependency for them.

## Consequences

- A link to `#verdicts` reaches the first `Verdicts` section of a page, and `#verdicts-1` the second, in the order the host composes them.
- The id of a section depends on the sections before it: moving a section can change the number of a later one, as moving a heading does in GitHub's Markdown.
