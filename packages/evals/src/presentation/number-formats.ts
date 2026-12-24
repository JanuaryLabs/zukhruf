// A share to one decimal, such as 5.2%; a level of 0.95 - 0.05, which is
// 0.8999999999999999, reads 90%.
const percents = new Intl.NumberFormat('en', {
  style: 'percent',
  maximumFractionDigits: 1,
});
export const percent = (value: number): string => percents.format(value);

// A difference with its sign, such as +0.030 or -0.019; 0 has none.
const differences = new Intl.NumberFormat('en', {
  signDisplay: 'exceptZero',
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});
export const signed = (value: number): string => differences.format(value);

// A confidence level as a percent to one decimal, or to the fewest more
// decimals at which a level below 1 no longer rounds to 100%: 0.975 reads
// 97.5%, 1 − 0.05 / 128 reads 99.96%, and 0.99995 reads 99.995%.
export const confidenceLevel = (level: number) => {
  const at = (digits: number) =>
    new Intl.NumberFormat('en', {
      style: 'percent',
      maximumFractionDigits: digits,
    }).format(level);
  let digits = 1;
  while (level < 1 && at(digits) === '100%' && digits < 20) digits += 1;
  return at(digits);
};
