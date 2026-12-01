import { BagOfWords } from '../bag-of-words.ts';
import type { Comparator } from '../comparator.ts';
import type { LeafValue } from '../leaf-pair.ts';

// Two leaves of any kind agree when they share a word as TokenF1 reads words
// (BagOfWords, SQuAD's normalize_answer, over str() of each value). The
// nearness of a ComparisonSpec by default.
export class SharesAWord implements Comparator {
  agrees(actual: LeafValue, expected: LeafValue): boolean {
    return BagOfWords.of(expected).shared(BagOfWords.of(actual)).hits > 0;
  }
}
