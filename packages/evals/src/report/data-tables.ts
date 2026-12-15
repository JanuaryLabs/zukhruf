import {
  type Cell,
  type Ends,
  type Experiment,
  type Mark,
  type SimultaneousInterval,
  type TestedVerdict,
  type Tone,
  count,
} from '../index.ts';
import type { Numbers } from './part.ts';

// A cell of text with no tone, as most cells of a table are.
export const plain = (text: string): Cell => ({ text, tone: 'neutral' });

// The icon and the word of each mark of a value pair, so that a mark never
// reads by colour alone.
export const marks: Readonly<
  Record<Mark, { readonly icon: string; readonly label: string }>
> = {
  agree: { icon: '✓', label: 'agrees' },
  near: { icon: '≈', label: 'near' },
  disagree: { icon: '✗', label: 'disagrees' },
  'only-expected': { icon: '−', label: 'only expected' },
  'only-actual': { icon: '+', label: 'only actual' },
};

// The icon of a tone beside its colour; a neutral value has none.
export const tones: Readonly<Record<Tone, string>> = {
  good: '✓',
  bad: '✗',
  neutral: '',
};

// A number that a value does not have shows as a dash.
export const fixed = (value: number) =>
  Number.isNaN(value) ? '—' : value.toFixed(3);

// A share to one decimal, such as 5.2%; a level of 0.95 - 0.05, which is
// 0.8999999999999999, reads 90%.
export const { format: percent } = new Intl.NumberFormat('en', {
  style: 'percent',
  maximumFractionDigits: 1,
});

// A difference with its sign, such as +0.030 or -0.019; 0 has none.
export const { format: signed } = new Intl.NumberFormat('en', {
  signDisplay: 'exceptZero',
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});

// The resamples that an interval comes from, when some had no value (#6267),
// such as " from 1,271 of 2,000 resamples"; an interval of all of them, or no
// interval, adds nothing.
export const kept = (
  interval:
    { readonly resamples: number; readonly nResamples: number } | undefined,
) =>
  interval === undefined || interval.resamples === interval.nResamples
    ? ''
    : ` from ${count(interval.resamples)} of ${count(interval.nResamples)} resamples`;

// A value with its interval, such as 0.868 [0.800, 0.930]. An interval with
// no known end, as a missing value has, is left out.
export const withEnds = (value: number, ends: Ends | undefined) =>
  ends === undefined || (Number.isNaN(ends.low) && Number.isNaN(ends.high))
    ? fixed(value)
    : `${fixed(value)} [${fixed(ends.low)}, ${fixed(ends.high)}]`;

// A value with its interval and the resamples the interval keeps (#6267).
export const withKept = ({ value, ends, interval }: Numbers) =>
  `${withEnds(value, ends)}${kept(interval)}`;

// The verdict cell of each result of a paired verdict, as Verdicts and
// AllPairs show it: an inconclusive test reads "no difference" on the page.
export const verdictCells: Readonly<
  Record<TestedVerdict['result'] | 'untested', Cell>
> = {
  better: { text: 'better', tone: 'good' },
  worse: { text: 'worse', tone: 'bad' },
  inconclusive: { text: 'no difference', tone: 'neutral' },
  untested: { text: 'untested', tone: 'neutral' },
};

// The paired difference of a verdict with its marginal interval, such as
// +0.024 [+0.004, +0.046].
export const difference = ({
  difference: { observed, low, high },
}: TestedVerdict) => `${signed(observed)} [${signed(low)}, ${signed(high)}]`;

// The simultaneous interval of a verdict in its family (ADR 0019), such as
// [+0.001, +0.049] at 97.5%, or [0, ∞) when its local level is 0.
export const simultaneous = (interval: SimultaneousInterval) => {
  if (interval.bounds === 'low') return '[0, ∞)';
  if (interval.bounds === 'high') return '(−∞, 0]';
  if (interval.bounds === 'none') return '(−∞, ∞)';
  const { low, high, level } = interval;
  return `[${signed(low)}, ${signed(high)}] at ${percent(level)}`;
};

// The total of a score on a run; a total of no whole has no value, where
// Ratio.value would show SOB's 0 (#6267).
export const total = (experiment: Experiment, name: string) =>
  fixed(experiment.total(name).ratio.quotient ?? Number.NaN);

// A time in milliseconds, in ms under a second (three significant digits,
// such as 7.91 ms or 850 ms) and in seconds with two decimals from a second
// up (such as 1.24 s): a search and a model call read on one page (Ezz,
// 2026-12-13, #8093).
export const duration = (ms: number) =>
  ms < 1000 ? `${Number(ms.toPrecision(3))} ms` : `${(ms / 1000).toFixed(2)} s`;
