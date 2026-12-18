// scipy.special.ndtri of SciPy 1.18.0: the inverse of ndtr, the value z
// whose standard normal cumulative distribution is y, ported from the Cephes
// code that SciPy takes (xsf/cephes/ndtri.h). For y from exp(-2) to
// 1 − exp(-2) it reads no log, and the bits are SciPy's. Beyond it, it reads
// log and sqrt: Cephes reads the log of the C library and this port reads
// V8's Math.log, which can give other last bits (ndtri.golden.test.ts
// measures how many). y is from 0 to 1: ndtri(0) is −Infinity and ndtri(1)
// is Infinity.
// Each coefficient below is the shortest literal of the double that Cephes
// writes with 21 digits; each double is in the bytes of SciPy 1.18.0's
// scipy/special/_ufuncs.so, a negative one as its absolute value where the
// compiler subtracts it (ADR 0010).
export function ndtri(y0: number): number {
  if (!(y0 >= 0 && y0 <= 1))
    throw new RangeError(`ndtri reads a probability from 0 to 1, not ${y0}`);
  if (y0 === 0) return -Infinity;
  if (y0 === 1) return Infinity;
  const upper = y0 > 1 - EXP_MINUS_2;
  const y = upper ? 1 - y0 : y0;
  if (y > EXP_MINUS_2) {
    const centered = y - 0.5;
    const square = centered * centered;
    const x =
      centered + centered * ((square * polevl(square, P0)) / p1evl(square, Q0));
    return x * S2PI;
  }
  const x = Math.sqrt(-2 * Math.log(y));
  const x0 = x - Math.log(x) / x;
  const z = 1 / x;
  const x1 =
    x < 8
      ? (z * polevl(z, P1)) / p1evl(z, Q1)
      : (z * polevl(z, P2)) / p1evl(z, Q2);
  const tail = x0 - x1;
  return upper ? tail : -tail;
}

// exp(-2), where Cephes moves from the central rational function to the
// tails.
const EXP_MINUS_2 = 0.1353352832366127;

// sqrt(2π).
const S2PI = 2.5066282746310007;

const P0 = [
  -59.96335010141079, 98.00107541859997, -56.67628574690703, 13.931260938727968,
  -1.2391658386738125,
];
const Q0 = [
  1.9544885833814176, 4.676279128988815, 86.36024213908905, -225.46268785411937,
  200.26021238006066, -82.03722561683334, 15.90562251262117, -1.1833162112133,
];
const P1 = [
  4.0554489230596245, 31.525109459989388, 57.16281922464213, 44.08050738932008,
  14.684956192885803, 2.1866330685079025, -0.1402560791713545,
  -0.03504246268278482, -0.0008574567851546854,
];
const Q1 = [
  15.779988325646675, 45.39076351288792, 41.3172038254672, 15.04253856929075,
  2.504649462083094, -0.14218292285478779, -0.03808064076915783,
  -0.0009332594808954574,
];
const P2 = [
  3.2377489177694603, 6.915228890689842, 3.9388102529247444, 1.3330346081580755,
  0.20148538954917908, 0.012371663481782003, 0.00030158155350823543,
  2.6580697468673755e-6, 6.239745391849833e-9,
];
const Q2 = [
  6.02427039364742, 3.6798356385616087, 1.3770209948908132, 0.21623699359449663,
  0.013420400608854318, 0.00032801446468212774, 2.8924786474538068e-6,
  6.790194080099813e-9,
];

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
