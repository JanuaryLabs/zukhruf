import type { Design } from './design.ts';

// The title and the first real sentences of a report. News puts the main
// facts first, so the lead holds most of the event.
export type Lead = {
  // Null when the report has no title and no real sentence.
  readonly title: string | null;
  readonly sentences: readonly string[];
};

// True for the key of a segment that the publisher repeats in its reports
// (src/templates.ts).
export type IsTemplate = (key: string) => boolean;

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
const none: IsTemplate = () => false;

// How a design reads the title and the body of a report: which segments of
// the body are real sentences, the lead they make and the numbers of the
// report (Design['lead']).
export class LeadRule {
  readonly #rule: Design['lead'];

  constructor(rule: Design['lead']) {
    this.#rule = rule;
  }

  // A report without a title takes its first real sentence as the title.
  lead(title: string, body: string, isTemplate: IsTemplate = none): Lead {
    const real = this.#realSentences(body, title, isTemplate);
    const resolved = title ? clean(title) : (real.shift() ?? null);
    return { title: resolved, sentences: real.slice(0, this.#rule.sentences) };
  }

  // The segments of a body, in order, each with its key: the segment in lower
  // case, with one space between words. With a clean rule, the URLs go away
  // before the sentence split, so a "?" or a "." in a URL splits no sentence.
  segments(body: string): { readonly segment: string; readonly key: string }[] {
    const text =
      this.#rule.clean === undefined ? body : body.replace(this.#urls(), ' ');
    return [...segmenter.segment(text)].flatMap(({ segment }) => {
      const key = clean(segment).toLowerCase();
      return key ? [{ segment, key }] : [];
    });
  }

  // The numbers and version-like tokens of a report, such as "4.5", "rc1",
  // "v14", "143,000" and "2017". A thousands separator and a leading "v" go
  // away, so "143,000" is "143000" and "v14" is "14". They come from the
  // title and the body; with a clean rule, not from the URLs and the template
  // segments of the body.
  numbers(
    title: string,
    body: string,
    isTemplate: IsTemplate = none,
  ): Set<string> {
    const numbers = new Set<string>();
    for (const [match] of this.#numberText(title, body, isTemplate)
      .toLowerCase()
      .matchAll(/[a-z]*\d[\d.,]*[a-z\d]*/gu)) {
      let token = match
        .replace(/[.,]+$/u, '')
        .replace(/(\d),(?=\d{3}\b)/gu, '$1');
      if (/^v\d/u.test(token)) token = token.slice(1);
      if (token) numbers.add(token);
    }
    return numbers;
  }

  #numberText(title: string, body: string, isTemplate: IsTemplate): string {
    if (this.#rule.clean === undefined) return `${title}\n${body}`;
    const kept = this.segments(body)
      .filter(({ key }) => !isTemplate(key))
      .map(({ segment }) => segment);
    return `${title}\n${kept.join(' ')}`;
  }

  // The real sentences of a body, in order, without their URLs and without
  // the template segments of its publisher. A sentence that starts with the
  // title loses that prefix.
  #realSentences(
    body: string,
    title: string,
    isTemplate: IsTemplate,
  ): string[] {
    const prefix = title ? clean(title).toLowerCase() : null;
    const sentences: string[] = [];
    for (const { segment, key } of this.segments(body)) {
      if (isTemplate(key)) continue;
      let sentence = clean(segment);
      if (!this.#isReal(sentence)) continue;
      sentence = clean(sentence.replace(this.#urls(), ' '));
      if (prefix !== null && sentence.toLowerCase().startsWith(prefix))
        sentence = clean(sentence.slice(prefix.length));
      if (sentence && this.#isReal(sentence)) sentences.push(sentence);
    }
    return sentences;
  }

  // A segment is a real sentence when URLs are at most half of its
  // characters, and the rest has enough words and is mostly letters. Blank
  // lines, captions, bylines and URL lines are not real sentences.
  #isReal(segment: string): boolean {
    const compact = segment.replace(/\s+/gu, '');
    if (!compact) return false;
    const urlCharacters = (compact.match(this.#urls()) ?? []).reduce(
      (sum, url) => sum + url.length,
      0,
    );
    if (urlCharacters / compact.length > this.#rule.maxUrlShare) return false;
    const rest = segment.replace(this.#urls(), ' ');
    if (
      (rest.match(/\p{L}[\p{L}\p{M}'’-]*/gu) ?? []).length < this.#rule.minWords
    )
      return false;
    const characters = rest.replace(/\s/gu, '');
    const letters = (rest.match(/\p{L}/gu) ?? []).length;
    return letters / characters.length >= this.#rule.minLetterRatio;
  }

  // A new expression for each use, because a global expression keeps its
  // lastIndex.
  #urls(): RegExp {
    return new RegExp(this.#rule.urlPattern, 'giu');
  }
}

function clean(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}
