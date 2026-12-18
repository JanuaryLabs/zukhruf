import {
  type Cell,
  type PairVerdict,
  type Primitive,
  type RunLog,
  type Section,
  Table,
  type Weighted,
  count,
  simultaneousNotation,
} from '../index.ts';
import {
  cannotReject,
  difference,
  fixed,
  kept,
  plain,
  total,
  verdictCells,
} from './data-tables.ts';

const conjunction = new Intl.ListFormat('en', { type: 'conjunction' });

// "bm25 and porter", "bm25, porter, and e5".
const list = (items: readonly string[]) => conjunction.format(items);

const pairs = (size: number) => (size === 1 ? 'pair' : 'pairs');

// Does each run differ from each other run beyond chance on one score? The
// verdicts are those of AllPairsVerdicts over the runs of the logs, in their
// order (ADR 0013, point 10; report ADR 0009): the info.id of each log is the
// id of a run of the verdicts, and logs whose pairs are not the verdicts' are
// a RangeError. As ranx's compare report, a table gives each run's total and
// the runs it is better than beyond chance; as PyTerrier's experiment with a
// correction, a table gives each pair's difference, p and Holm-adjusted p,
// with the pair's marginal interval and its simultaneous interval in the Holm
// graph (ADR 0019). Below the tables, a note names each pair whose test
// cannot reject it at its local level, as "unicode61 against bm25".
// The claim names each run that is better than another, the family when it
// holds more than one pair, and counts the pairs with no difference and the
// untested pairs (report ADR 0002).
export class AllPairs<Answer, C extends Weighted> implements Section {
  readonly id = 'all-pairs';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    logs: readonly [
      RunLog<Answer, C>,
      RunLog<Answer, C>,
      ...RunLog<Answer, C>[],
    ],
    { verdicts }: { readonly verdicts: readonly PairVerdict[] },
  ) {
    const logPairs = logs.flatMap((first, at) =>
      logs.slice(at + 1).map((second) => ({ first, second })),
    );
    const rows = verdicts.flatMap((entry, at) => {
      const pair = logPairs[at];
      return pair?.first.info.id === entry.first &&
        pair.second.info.id === entry.second
        ? [{ entry, ...pair }]
        : [];
    });
    const [head] = rows;
    if (
      head === undefined ||
      rows.length !== logPairs.length ||
      rows.length !== verdicts.length
    )
      throw new RangeError(
        `The runs give the pairs [${logPairs.map(({ first, second }) => `(${first.info.id}, ${second.info.id})`).join(', ')}], and the verdicts compare [${verdicts.map(({ first, second }) => `(${first}, ${second})`).join(', ')}]`,
      );
    const { name } = head.entry.verdict;
    const wins = rows.flatMap(({ entry: { result }, first, second }) => {
      if (result === 'better') return [{ winner: second, loser: first }];
      if (result === 'worse') return [{ winner: first, loser: second }];
      return [];
    });
    const beaten = (log: RunLog<Answer, C>) =>
      logs
        .filter((other) =>
          wins.some(({ winner, loser }) => winner === log && loser === other),
        )
        .map(({ info }) => info.label);
    const tested = verdicts.filter((entry) => 'adjusted' in entry).length;
    const untested = verdicts.length - tested;
    const ties = verdicts.filter(
      ({ result }) => result === 'inconclusive',
    ).length;
    const corrected =
      tested > 1 ? `, corrected for ${count(tested)} pairs` : '';
    const statements = logs.flatMap((log) => {
      const losers = beaten(log);
      return losers.length === 0
        ? []
        : [`${log.info.label} is better than ${list(losers)}`];
    });
    const untestedPart =
      untested === 0 ? [] : [`${count(untested)} untested ${pairs(untested)}`];
    if (tested === 0)
      this.claim = `${name} is untested: no resample gave it a whole in both runs of any pair`;
    else if (statements.length === 0)
      this.claim = [
        `No difference beyond chance on ${name}${corrected}`,
        ...untestedPart,
      ].join('; ');
    else
      this.claim = [
        `Beyond chance on ${name}${corrected}: ${statements.join('; ')}`,
        ...(ties === 0
          ? []
          : [`${count(ties)} ${pairs(ties)} with no difference`]),
        ...untestedPart,
      ].join('; ');
    const runRow = (log: RunLog<Answer, C>): Cell[] => {
      const losers = beaten(log);
      return [
        plain(log.info.label),
        plain(total(log.experiment(), name)),
        plain(losers.length === 0 ? '—' : list(losers)),
      ];
    };
    const pairRow = ({
      entry,
      first,
      second,
    }: (typeof rows)[number]): Cell[] => [
      plain(second.info.label),
      plain(first.info.label),
      ...('adjusted' in entry
        ? [
            plain(`${difference(entry.verdict)}${kept(entry.verdict)}`),
            plain(fixed(entry.verdict.p)),
            plain(fixed(entry.adjusted)),
            plain(simultaneousNotation(entry.simultaneous)),
          ]
        : [plain('—'), plain('—'), plain('—'), plain('—')]),
      verdictCells[entry.result],
    ];
    this.primitives = [
      new Table(['run', name, 'better than'], logs.map(runRow)),
      new Table(
        [
          'run',
          'against',
          'difference, marginal interval',
          'p',
          'Holm-adjusted p',
          'simultaneous interval',
          'verdict',
        ],
        rows.map(pairRow),
      ),
      ...rows.flatMap(({ entry, first, second }) =>
        'adjusted' in entry
          ? cannotReject(
              `${second.info.label} against ${first.info.label}`,
              entry,
            )
          : [],
      ),
    ];
  }
}
