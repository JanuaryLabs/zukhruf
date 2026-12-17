// A keyword that the reader types. A string matches at the start of a word,
// in any case: "secur" matches "Security" and "securing", but not
// "cybersecurity". A regular expression matches as it is (docs/adr/0003).
export type Keyword = string | RegExp;

// The keywords of one interest, each one made a pattern once.
export class Keywords {
  readonly #patterns: readonly RegExp[];

  constructor(keywords: readonly Keyword[]) {
    this.#patterns = keywords.map((keyword) => {
      if (keyword instanceof RegExp) return keyword;
      const escaped = keyword.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}`, 'iu');
    });
  }

  get size(): number {
    return this.#patterns.length;
  }

  // True when one keyword is in the text.
  matches(text: string): boolean {
    return this.#patterns.some((pattern) => text.search(pattern) !== -1);
  }
}
