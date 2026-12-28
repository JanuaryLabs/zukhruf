import { entryStart } from '../../generators/env-file.ts';

const entry = new RegExp(
  `(${entryStart('ALLOWED_ORIGINS')}[^\\S\\r\\n]*)(["']?)([^"'#\\r\\n]*)`,
  'gm',
);

interface Move {
  /** The origin of a web app that auth wrote up to 0.8.857. */
  old: string;
  /** The one that auth writes now, with the variable of Compose. */
  origin: string;
  /** Origins of portless that need no step: the old ones of every web app, and the address of this one. */
  known: readonly string[];
}

const items = (value: string) => value.split(',').map((item) => item.trim());

/** Each origin in the ALLOWED_ORIGINS of an env file. */
export const originsOf = (text: string): string[] =>
  [...text.matchAll(entry)].flatMap(([, , , value = '']) => items(value));

/** Gives ALLOWED_ORIGINS the new origin of a web app, and says what a person must write there by hand. */
export function moveOrigin(
  text: string,
  { old, origin, known }: Move,
): { text: string; byHand: string[] } {
  const byHand: string[] = [];
  const moved = text.replaceAll(
    entry,
    (whole: string, head: string, quote: string, value: string) => {
      const origins = items(value);
      const isListed = origins.includes(old) || origins.includes(origin);
      const changed = origins.filter((item) =>
        isListed
          ? item !== old && hostname(item) === hostname(old)
          : hostname(item)?.endsWith('.localhost') &&
            hostname(item) !== hostname(origin) &&
            !known.includes(item),
      );
      if (changed.length > 0)
        byHand.push(
          `names ${changed.join(' and ')}, which auth did not write, so that stays. By hand: add ${origin}, with the port of your portless proxy when it is not 443`,
        );
      if (!origins.includes(old)) return whole;
      if (quote === "'") {
        byHand.push(
          `is in single quotes, in which Compose fills in no variable, so it stays. By hand: write it in double quotes, with ${origin} in place of ${old}`,
        );
        return whole;
      }
      const next = value
        .split(',')
        .map((item) =>
          item.trim() === old ? item.replace(old, () => origin) : item,
        );
      return `${head}${quote}${next.join(',')}`;
    },
  );
  return { text: moved, byHand };
}

/** The host of an origin, or undefined for a text that is none. */
export const hostname = (origin: string) => URL.parse(origin)?.hostname;
