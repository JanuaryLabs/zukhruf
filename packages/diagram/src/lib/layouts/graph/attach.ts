import type { Box, Point } from '../../model/diagram-ir.ts';
import type { Connection, ConnectionEnd } from './connections.ts';
import { elementAt, lookUp } from './present.ts';
import { round } from './round.ts';
import { GRID } from './route-search.ts';
import {
  OPPOSITE,
  beyond,
  isVertical,
  pointOnSide,
  sideLine,
  sideSpan,
} from './sides.ts';
import { LAYOUT_TOKENS } from './tokens.ts';

/** Where a connection touches its two shapes, and where its stubs leave them. */
export type Attachment = {
  start: Point;
  startStub: Point;
  end: Point;
  endStub: Point;
};

/** The closest two slots on one side may lie: two grid lines, so their routes keep a line between them. */
const SLOT_PITCH = 2 * GRID;

type Slot = { connection: number; role: 'from' | 'to'; end: ConnectionEnd };
type Interval = [number, number];

/**
 * Picks where every connection touches its shapes. A junction end is its
 * centre and a port end is its port. The other ends that share a side of a
 * shape split the free part of it, clear of the corners and of a caption on
 * that side, into even slots, ordered by where their other ends lie, so they
 * do not cross. A connection alone on two facing sides that overlap runs
 * straight across the middle of the widest part of the overlap that no
 * group label text lies on.
 */
export function attachConnections(
  connections: Connection[],
  /** Group label text, by group id: a straight line between two facing sides passes beside it. */
  groupLabels: { group: string; box: Box }[],
): Attachment[] {
  const fixed = (end: ConnectionEnd): Point | undefined => {
    if (end.port) return end.port.point;
    if (end.shape.kind === 'junction') return centre(end.shape.box);
    return undefined;
  };

  const bySide = new Map<string, Slot[]>();
  for (const [index, connection] of connections.entries()) {
    for (const role of ['from', 'to'] as const) {
      const end = connection[role];
      if (fixed(end)) continue;
      const key = sideKey(end);
      bySide.set(key, [
        ...(bySide.get(key) ?? []),
        { connection: index, role, end },
      ]);
    }
  }
  const crowd = (end: ConnectionEnd) => lookUp(bySide, sideKey(end)).length;

  /** Where each slot end touches its side, by `${connection}:${role}`. */
  const touches = new Map<string, Point>();
  const touchKey = (connection: number, role: 'from' | 'to') =>
    `${connection}:${role}`;
  for (const [index, { from, to }] of connections.entries()) {
    const between = groupLabels.flatMap(({ group, box }) =>
      group === from.shape.id || group === to.shape.id ? [] : [box],
    );
    const aligned = facingAlignment(
      from,
      to,
      fixed(from),
      fixed(to),
      crowd,
      between,
    );
    if (aligned) {
      touches.set(touchKey(index, 'from'), aligned.from);
      touches.set(touchKey(index, 'to'), aligned.to);
    }
  }

  for (const slots of bySide.values()) {
    const open = slots.filter(
      ({ connection, role }) => !touches.has(touchKey(connection, role)),
    );
    const [firstOpen] = open;
    if (firstOpen === undefined) continue;
    const { end } = firstOpen;
    const vertical = isVertical(end.side);
    const otherAt = ({ connection, role }: Slot) => {
      const { from, to } = elementAt(connections, connection);
      const other = role === 'from' ? to : from;
      const at = fixed(other) ?? centre(other.shape.box);
      return vertical ? at.x : at.y;
    };
    const ordered = open
      .map((slot, order) => ({ slot, order, at: otherAt(slot) }))
      .sort((a, b) => a.at - b.at || a.order - b.order);
    const alongs = spread(end, ordered.length);
    const free = freeIntervals(end, ordered.length);
    for (const [index, { slot, at }] of ordered.entries()) {
      // A slot whose other end is a fixed point on the facing side moves in line with it, when it stays in order and SLOT_PITCH clear.
      const { from, to } = elementAt(connections, slot.connection);
      const other = slot.role === 'from' ? to : from;
      if (to.side !== OPPOSITE[from.side] || !fixed(other)) continue;
      const before = alongs[index - 1] ?? -Infinity;
      const after = alongs[index + 1] ?? Infinity;
      const fits =
        at - before >= SLOT_PITCH &&
        after - at >= SLOT_PITCH &&
        free.some(([low, high]) => at >= low && at <= high);
      if (fits) alongs[index] = at;
    }
    for (const [index, { slot }] of ordered.entries()) {
      touches.set(
        touchKey(slot.connection, slot.role),
        pointOnSide(end.face, end.side, elementAt(alongs, index)),
      );
    }
  }

  // An end alone on a side that faces a shared side lines up with its slot there, so the connection runs straight.
  for (const [index, { from, to }] of connections.entries()) {
    if (fixed(from) || fixed(to)) continue;
    const ends = [
      { lone: from, loneRole: 'from', shared: to, sharedRole: 'to' },
      { lone: to, loneRole: 'to', shared: from, sharedRole: 'from' },
    ] as const;
    for (const { lone, loneRole, shared, sharedRole } of ends) {
      if (crowd(lone) !== 1 || crowd(shared) === 1) continue;
      const slot = lookUp(touches, touchKey(index, sharedRole));
      const between = groupLabels.flatMap(({ group, box }) =>
        group === from.shape.id || group === to.shape.id ? [] : [box],
      );
      const aligned =
        loneRole === 'from'
          ? facingAlignment(lone, shared, undefined, slot, crowd, between)?.from
          : facingAlignment(shared, lone, slot, undefined, crowd, between)?.to;
      if (aligned) touches.set(touchKey(index, loneRole), aligned);
    }
  }

  return connections.map((connection, index) => {
    const start =
      fixed(connection.from) ?? lookUp(touches, touchKey(index, 'from'));
    const end = fixed(connection.to) ?? lookUp(touches, touchKey(index, 'to'));
    const stub = stubLength(connection, start, end);
    return {
      start,
      startStub: beyond(start, connection.from.side, stub),
      end,
      endStub: beyond(end, connection.to.side, stub),
    };
  });
}

/**
 * The parts of a side a connection may touch: the side less its corner
 * inset, less what lies behind a caption on that side. A short side gives up
 * its corner inset before its slots come closer than SLOT_PITCH.
 */
function freeIntervals(end: ConnectionEnd, count: number): Interval[] {
  const { shape, side, face } = end;
  const [from, to] = sideSpan(face, side);
  const inset = Math.max(
    0,
    Math.min(shape.radius, (to - from - (count + 1) * SLOT_PITCH) / 2),
  );
  const vertical = isVertical(side);
  const line = sideLine(face, side);
  const outward = side === 'bottom' || side === 'right';
  const behind = shape.clear.flatMap((box): Interval[] => {
    const [near, far] = vertical
      ? [box.y, box.y + box.h]
      : [box.x, box.x + box.w];
    if (outward ? near < line : far > line) return [];
    return vertical
      ? [[box.x - SLOT_PITCH, box.x + box.w + SLOT_PITCH]]
      : [[box.y - SLOT_PITCH, box.y + box.h + SLOT_PITCH]];
  });
  return cut([[from + inset, to - inset]], behind);
}

/** The parts of `intervals` outside every one of `cuts`. */
function cut(intervals: Interval[], cuts: Interval[]): Interval[] {
  let free = intervals;
  for (const [cutStart, cutEnd] of cuts) {
    free = free
      .flatMap(([a, b]): Interval[] => [
        [a, Math.min(b, cutStart)],
        [Math.max(a, cutEnd), b],
      ])
      .filter(([low, high]) => high > low);
  }
  return free;
}

/**
 * Positions for `count` slots on the free parts of a side, in order along
 * it: each next slot goes to the part where slots would lie farthest apart,
 * and each part spaces its slots evenly.
 */
function spread(end: ConnectionEnd, count: number): number[] {
  const parts = freeIntervals(end, count).map(([a, b]) => ({ a, b, slots: 0 }));
  const pitchWithOneMore = ({ a, b, slots }: (typeof parts)[number]) =>
    (b - a) / (slots + 2);
  for (let placed = 0; placed < count && parts.length > 0; placed++) {
    const roomiest = parts.reduce((best, part) =>
      pitchWithOneMore(part) > pitchWithOneMore(best) ? part : best,
    );
    roomiest.slots++;
  }
  const alongs = parts.flatMap(({ a, b, slots }) =>
    Array.from(
      { length: slots },
      (_, slot) => a + ((slot + 1) / (slots + 1)) * (b - a),
    ),
  );
  // Rounded to the layout's output precision: when freeIntervals shrinks a
  // side to fit its slots exactly SLOT_PITCH apart, float drift lands just
  // under SLOT_PITCH.
  const closest = round(
    Math.min(
      ...parts.flatMap(({ a, b, slots }) =>
        slots > 1 ? [(b - a) / (slots + 1)] : [],
      ),
    ),
  );
  if (alongs.length < count || closest < SLOT_PITCH) {
    const { shape, side } = end;
    throw new Error(
      `Diagram ${shape.kind === 'group' ? 'group' : 'node'} "${shape.id}" side ${side} has no room for ${count} connections ${SLOT_PITCH}px apart beside its corners and caption.`,
    );
  }
  return alongs;
}

/**
 * Both ends on the middle of the widest part of the overlap of two facing
 * sides that no label in `labels` between the sides lies on, when the
 * connection is alone on each.
 */
function facingAlignment(
  from: ConnectionEnd,
  to: ConnectionEnd,
  fromFixed: Point | undefined,
  toFixed: Point | undefined,
  crowd: (end: ConnectionEnd) => number,
  labels: Box[],
): { from: Point; to: Point } | undefined {
  if (to.side !== OPPOSITE[from.side] || (fromFixed && toFixed)) return;
  if (!fromFixed && crowd(from) !== 1) return;
  if (!toFixed && crowd(to) !== 1) return;
  const vertical = isVertical(from.side);
  const free = (end: ConnectionEnd, at: Point | undefined): Interval[] => {
    if (!at) return freeIntervals(end, 1);
    const along = vertical ? at.x : at.y;
    return [[along, along]];
  };
  const lines = [sideLine(from.face, from.side), sideLine(to.face, to.side)];
  const [gapStart, gapEnd] = [Math.min(...lines), Math.max(...lines)];
  const inGap = labels.flatMap(({ x, y, w, h }): Interval[] => {
    const [across, acrossEnd, along, alongEnd] = vertical
      ? [y, y + h, x, x + w]
      : [x, x + w, y, y + h];
    return across < gapEnd && acrossEnd > gapStart ? [[along, alongEnd]] : [];
  });
  const widest = free(from, fromFixed)
    .flatMap(([a0, a1]) =>
      free(to, toFixed).flatMap(([b0, b1]) =>
        cut([[Math.max(a0, b0), Math.min(a1, b1)]], inGap),
      ),
    )
    .filter(([low, high]) => low <= high)
    .sort((a, b) => b[1] - b[0] - (a[1] - a[0]))[0];
  if (!widest) return;
  const along = (widest[0] + widest[1]) / 2;
  return {
    from: fromFixed ?? pointOnSide(from.face, from.side, along),
    to: toFixed ?? pointOnSide(to.face, to.side, along),
  };
}

/**
 * A stub is STUB long, except between two ends that face each other closer
 * than two stubs: then each stub reaches half way, so they meet in the gap.
 */
function stubLength(connection: Connection, start: Point, end: Point): number {
  const { from, to } = connection;
  if (to.side !== OPPOSITE[from.side]) return LAYOUT_TOKENS.STUB;
  const gap =
    (isVertical(from.side) ? end.y - start.y : end.x - start.x) *
    (from.side === 'bottom' || from.side === 'right' ? 1 : -1);
  return gap > 0 && gap < 2 * LAYOUT_TOKENS.STUB ? gap / 2 : LAYOUT_TOKENS.STUB;
}

function sideKey(end: ConnectionEnd): string {
  return `${end.shape.id}\u0000${end.side}`;
}

function centre(box: Box): Point {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}
