// scipy.special.ndtr of SciPy 1.18.0: the cumulative distribution of the
// standard normal distribution, ported from the Cephes code that SciPy
// takes (xsf/cephes/ndtr.h: ndtr, erf and erfc). For |z| below sqrt(2) the
// bits are SciPy's. Above it erfc reads exp(-x^2): Cephes reads the exp of
// the C library and this port reads V8's Math.exp (fdlibm), which can give
// other last bits, so the value is within 4 ULP of SciPy's, the most that
// 60,000 z of the review of #7182 found (ADR 0008).
// Each coefficient below is the shortest literal of the double that Cephes
// writes with 21 digits; each double is in the bytes of SciPy 1.18.0's
// scipy/special/_ufuncs.so (ADR 0008).
export function ndtr(a: number): number {
  const x = a * Math.SQRT1_2;
  const z = Math.abs(x);
  if (z < Math.SQRT1_2) return 0.5 + 0.5 * erf(x);
  const y = 0.5 * erfc(z);
  return x > 0 ? 1 - y : y;
}

// The largest x for which exp(x) is finite: MAXLOG of Cephes.
const MAXLOG = 709.782712893384;

const P = [
  2.461969814735305e-10, 0.5641895648310689, 7.463210564422699,
  48.63719709856814, 196.5208329560771, 526.4451949954773, 934.5285271719576,
  1027.5518868951572, 557.5353353693994,
];
const Q = [
  13.228195115474499, 86.70721408859897, 354.9377788878199, 975.7085017432055,
  1823.9091668790973, 2246.3376081871097, 1656.6630919416134, 557.5353408177277,
];
const R = [
  0.5641895835477551, 1.275366707599781, 5.019050422511805, 6.160210979930536,
  7.4097426995044895, 2.9788666537210022,
];
const S = [
  2.2605286322011726, 9.396035249380015, 12.048953980809666, 17.08144507475659,
  9.608968090632859, 3.369076451000815,
];
const T = [
  9.604973739870516, 90.02601972038427, 2232.005345946843, 7003.325141128051,
  55592.30130103949,
];
const U = [
  33.56171416475031, 521.3579497801527, 4594.323829709801, 22629.000061389095,
  49267.39426086359,
];

function erf(x: number): number {
  if (x < 0) return -erf(-x);
  if (Math.abs(x) > 1) return 1 - erfc(x);
  const z = x * x;
  return (x * polevl(z, T)) / p1evl(z, U);
}

function erfc(a: number): number {
  const x = Math.abs(a);
  if (x < 1) return 1 - erf(a);
  const z = -a * a;
  if (z < -MAXLOG) return a < 0 ? 2 : 0;
  const power = Math.exp(z);
  const [p, q] =
    x < 8 ? [polevl(x, P), p1evl(x, Q)] : [polevl(x, R), p1evl(x, S)];
  const y = (power * p) / q;
  return a < 0 ? 2 - y : y;
}

// The polynomial of the coefficients at x, by Horner's rule, from the
// highest degree: polevl of Cephes.
function polevl(x: number, coefficients: readonly number[]): number {
  return coefficients.reduce((total, coefficient) => total * x + coefficient);
}

// polevl with a first coefficient of 1 that the coefficients leave out:
// p1evl of Cephes.
function p1evl(x: number, coefficients: readonly number[]): number {
  return coefficients.reduce(
    (total, coefficient) => total * x + coefficient,
    1,
  );
}
