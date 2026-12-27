// What a refused grade should have been. trec_eval, pytrec_eval and ranx hold a
// grade in 64 bits, and the safe integers are the part of those that a number
// holds with no rounding, so each format reads back the grade that it wrote
// (ranking ADR 0007).
export const WHOLE_GRADE = `a whole number from ${Number.MIN_SAFE_INTEGER} to ${Number.MAX_SAFE_INTEGER}`;
