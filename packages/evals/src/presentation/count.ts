// A count of things with a thousands separator, such as 1,271, which every
// section of every family writes counts with. A plain const, not
// `const { format: count } = …`: TypeScript 7.1 keeps a destructuring in the
// .d.ts, and API Extractor cannot read it (#9477).
export const count = new Intl.NumberFormat('en').format;
