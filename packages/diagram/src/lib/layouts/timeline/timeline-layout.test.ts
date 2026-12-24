import assert from 'node:assert/strict';
import { test } from 'node:test';

import { itemAt } from '../../../testing/items.ts';
import {
  ACTOR_H,
  ROW_H,
  SEQ_W,
  type TimelineLayoutSpec,
  buildTimelineSegments,
  computeBoxedSignal,
  computeTimelineLayout,
} from './timeline-layout.ts';

/** The distance from each number to the next one. */
function steps(values: readonly number[]): number[] {
  return values.slice(1).map((value, index) => value - itemAt(values, index));
}

const MULTI_LANE_WITH_FRAME: TimelineLayoutSpec = {
  title: [
    'Codex drives the app with Chrome',
    'DevTools MCP to validate its work',
  ],
  lanes: [
    { id: 'codex', label: ['CODEX'], accent: true },
    { id: 'app', label: ['APP'] },
    { id: 'chrome', label: ['CHROME', 'DEVTOOLS'] },
  ],
  signals: [
    {
      from: 'codex',
      to: 'chrome',
      label: ['Select target', '+ clear console'],
      accent: true,
    },
    { from: 'codex', to: 'chrome', label: ['Snapshot BEFORE'], accent: true },
    { from: 'codex', to: 'chrome', label: ['Trigger UI path'], accent: true },
    {
      from: 'app',
      to: 'chrome',
      label: ['Runtime events', '(during interaction)'],
      dim: true,
    },
    { from: 'codex', to: 'chrome', label: ['Snapshot AFTER'], accent: true },
    {
      from: 'codex',
      to: 'chrome',
      label: ['Apply fix + restart'],
      accent: true,
    },
  ],
  frame: {
    label: 'UNTIL CLEAN',
    signals: [
      {
        from: 'codex',
        to: 'chrome',
        label: ['Re-run validation'],
        accent: true,
      },
      { from: 'chrome', to: 'codex', label: ['Report'], dim: true },
    ],
  },
};

test('actor count and IDs match spec', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  assert.equal(layout.lanes.length, MULTI_LANE_WITH_FRAME.lanes.length);
  assert.deepEqual(
    layout.lanes.map((a) => a.id),
    MULTI_LANE_WITH_FRAME.lanes.map((a) => a.id),
  );
});

test('actor centers are evenly distributed across diagram width', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  const xs = layout.lanes.map((a) => a.centerX);
  const total = xs.length;
  assert.deepEqual(
    xs,
    xs.map((_, i) => (SEQ_W / total) * i + SEQ_W / total / 2),
  );
  const gaps = steps(xs);
  const firstGap = itemAt(gaps, 0);
  assert.deepEqual(
    gaps.filter((gap) => !(Math.abs(gap - firstGap) < 1e-9)),
    [],
    `each gap between two lanes should equal the first (${firstGap})`,
  );
});

test('top lanes and bottom lanes mirror at top and bottom of diagram', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  assert.equal(layout.lanes.length, 3);
  assert.deepEqual(
    layout.lanes.filter((a) => !(a.topRectY + ACTOR_H < a.bottomRectY)),
    [],
    'each top actor sits above its bottom actor with a gap',
  );
});

test('signals stack vertically with constant ROW_H spacing', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  assert.deepEqual(
    steps(layout.signals.map((signal) => signal.rowY)),
    [ROW_H, ROW_H, ROW_H, ROW_H, ROW_H],
    'each message should be ROW_H below the message before it',
  );
});

test('frame frame is positioned below last main message and bottom lanes below frame', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  assert.ok(layout.frame, 'spec has a frame');

  const lastMainMsg = itemAt(layout.signals, -1);
  assert.ok(
    layout.frame.y > lastMainMsg.rowY,
    `frame top y (${layout.frame.y}) should be below last main message y (${lastMainMsg.rowY})`,
  );

  const frameBottom = layout.frame.y + layout.frame.height;
  assert.equal(layout.lanes.length, 3);
  assert.deepEqual(
    layout.lanes.filter((actor) => !(actor.bottomRectY > frameBottom)),
    [],
    `each bottom actor should be below the bottom of the frame (${frameBottom})`,
  );
});

test('frame signals stack inside the frame frame and after the last main message', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  assert.ok(layout.frame);

  const lastMainMsg = itemAt(layout.signals, -1);
  const { y, height, signals } = layout.frame;
  assert.equal(signals.length, 2);
  assert.deepEqual(
    signals.filter((signal) => !(signal.rowY > lastMainMsg.rowY)),
    [],
    'each frame message is below the last main message',
  );
  assert.deepEqual(
    signals.filter(({ rowY }) => !(rowY > y && rowY < y + height)),
    [],
    'each frame message is within the bounds of the frame',
  );
  assert.deepEqual(
    steps(signals.map((signal) => signal.rowY)),
    [ROW_H],
    'frame signals have ROW_H spacing',
  );
});

test('segment timeline covers exactly [0, 1] with no gaps or overlaps', () => {
  const totalSignals = MULTI_LANE_WITH_FRAME.signals.length;
  const frameMsgs = MULTI_LANE_WITH_FRAME.frame?.signals.length ?? 0;
  const segments = buildTimelineSegments(totalSignals, true, frameMsgs);

  assert.equal(itemAt(segments, 0).start, 0, 'first segment starts at 0');
  assert.equal(itemAt(segments, -1).end, 1, 'last segment ends at 1');
  assert.deepEqual(
    segments.slice(1).map((segment) => segment.start),
    segments.slice(0, -1).map((segment) => segment.end),
    'each segment starts where the one before it ends (no gap, no overlap)',
  );
  assert.deepEqual(
    segments.slice(1).filter((segment) => !(segment.end > segment.start)),
    [],
    'each segment has positive duration',
  );
});

test('segment count = 1 (top lanes) + N main + (1 frame frame + M frame msgs) + 1 (bottom lanes)', () => {
  const totalSignals = MULTI_LANE_WITH_FRAME.signals.length;
  const frameMsgs = MULTI_LANE_WITH_FRAME.frame?.signals.length ?? 0;
  const withLoop = buildTimelineSegments(totalSignals, true, frameMsgs);
  assert.equal(
    withLoop.length,
    1 + totalSignals + 1 + frameMsgs + 1,
    'segment count with frame',
  );

  const withoutLoop = buildTimelineSegments(totalSignals, false, 0);
  assert.equal(
    withoutLoop.length,
    1 + totalSignals + 1,
    'segment count without frame',
  );
});

test('spec without frame produces no frame in layout and no frame segments', () => {
  const noFrameTimeline: TimelineLayoutSpec = {
    title: ['Test'],
    lanes: [
      { id: 'a', label: ['A'] },
      { id: 'b', label: ['B'] },
    ],
    signals: [{ from: 'a', to: 'b', label: ['hello'] }],
  };

  const layout = computeTimelineLayout(noFrameTimeline);
  assert.equal(layout.frame, null, 'no frame in layout');

  const lastMainMsg = itemAt(layout.signals, -1);
  assert.equal(layout.lanes.length, 2);
  assert.deepEqual(
    layout.lanes.filter((actor) => !(actor.bottomRectY > lastMainMsg.rowY)),
    [],
    'bottom actor below last message even without frame',
  );
});

test('lifelines span from below top lanes to top of bottom lanes', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  assert.ok(
    layout.lifelineYStart > itemAt(layout.lanes, 0).topRectY,
    'lifelines start below top actor rect top',
  );
  assert.ok(
    layout.lifelineYEnd <= itemAt(layout.lanes, 0).bottomRectY,
    'lifelines end at or before bottom actor top',
  );
  assert.ok(
    layout.lifelineYEnd > layout.lifelineYStart,
    'lifelines have positive length',
  );
});

test('every message references lanes that exist in the layout', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  const actorIds = new Set(layout.lanes.map((a) => a.id));
  assert.equal(layout.signals.length, 6);
  assert.deepEqual(
    layout.signals
      .flatMap(({ from, to }) => [from, to])
      .filter((id) => !actorIds.has(id)),
    [],
    'no message references an unknown actor',
  );
});

test('computeBoxedSignal source-anchored L→R splits the path into source stub and target stub around the box', () => {
  const geom = computeBoxedSignal({
    fromX: 100,
    toX: 700,
    rowY: 300,
    boxW: 200,
    boxH: 60,
    stub: 12,
    position: 'source',
    headInset: 6,
  });

  assert.equal(geom.stubA.x1, 100, 'stubA starts at source lifeline');
  assert.equal(
    geom.stubA.x2,
    112,
    'stubA ends at box near edge (fromX + stub)',
  );
  assert.equal(geom.boxLeft, 112, 'box left edge sits at fromX + stub');
  assert.equal(geom.boxRight, 312, 'box right edge is boxLeft + boxW');
  assert.equal(geom.stubB.x1, 312, 'stubB starts at box far edge');
  assert.equal(
    geom.stubB.x2,
    694,
    'stubB ends just shy of target (toX - headInset)',
  );
  assert.equal(geom.boxTop, 270, 'box top is rowY - boxH/2');
  assert.equal(geom.boxBottom, 330, 'box bottom is rowY + boxH/2');
});

test('computeBoxedSignal source-anchored R→L mirrors the geometry: box hugs source on its left, arrow points left', () => {
  const geom = computeBoxedSignal({
    fromX: 700,
    toX: 100,
    rowY: 300,
    boxW: 200,
    boxH: 60,
    stub: 12,
    position: 'source',
    headInset: 6,
  });

  assert.equal(geom.stubA.x1, 700, 'stubA starts at source lifeline');
  assert.equal(
    geom.stubA.x2,
    688,
    'stubA ends at box near edge (fromX - stub)',
  );
  assert.equal(geom.boxRight, 688, 'box right edge sits at fromX - stub');
  assert.equal(geom.boxLeft, 488, 'box left edge is boxRight - boxW');
  assert.equal(
    geom.stubB.x1,
    488,
    'stubB starts at box far edge (boxLeft for R→L)',
  );
  assert.equal(
    geom.stubB.x2,
    106,
    'stubB ends just shy of target (toX + headInset)',
  );
});

test('computeBoxedSignal center-anchored places the box centered between source and target', () => {
  const geom = computeBoxedSignal({
    fromX: 100,
    toX: 700,
    rowY: 300,
    boxW: 200,
    boxH: 60,
    stub: 12,
    position: 'center',
    headInset: 6,
  });

  assert.equal(geom.boxLeft, 300, 'box left = midX - boxW/2');
  assert.equal(geom.boxRight, 500, 'box right = midX + boxW/2');
  assert.equal(geom.stubA.x1, 100, 'stubA starts at source lifeline');
  assert.equal(geom.stubA.x2, 300, 'stubA ends at boxLeft');
  assert.equal(geom.stubB.x1, 500, 'stubB starts at boxRight');
  assert.equal(geom.stubB.x2, 694, 'stubB ends at toX - headInset');
});

test('computeBoxedSignal target-anchored hugs target with short arrow stub on the target side', () => {
  const geom = computeBoxedSignal({
    fromX: 100,
    toX: 700,
    rowY: 300,
    boxW: 200,
    boxH: 60,
    stub: 12,
    position: 'target',
    headInset: 6,
  });

  assert.equal(geom.boxRight, 688, 'box right edge = toX - stub');
  assert.equal(geom.boxLeft, 488, 'box left edge = boxRight - boxW');
  assert.equal(geom.stubA.x1, 100, 'stubA starts at source lifeline');
  assert.equal(
    geom.stubA.x2,
    488,
    'stubA ends at boxLeft (long stub from source)',
  );
  assert.equal(geom.stubB.x1, 688, 'stubB starts at boxRight');
  assert.equal(
    geom.stubB.x2,
    694,
    'stubB ends at toX - headInset (short arrow into target)',
  );
});

test('computeBoxedSignal throws when the box cannot fit between source and target with stub and arrowhead', () => {
  assert.throws(
    () =>
      computeBoxedSignal({
        fromX: 100,
        toX: 200,
        rowY: 300,
        boxW: 200,
        boxH: 60,
        stub: 12,
        position: 'source',
        headInset: 6,
      }),
    /box .* overflows .* lane distance/i,
  );
});

test('message segment timing precedes frame frame, which precedes frame signals, which precedes bottom lanes', () => {
  const layout = computeTimelineLayout(MULTI_LANE_WITH_FRAME);
  assert.ok(layout.frame);

  const lastMainMsg = itemAt(layout.signals, -1);
  assert.ok(
    lastMainMsg.segmentEnd <= layout.frame.segmentStart,
    'last main message ends at or before frame frame starts',
  );

  const { segmentEnd } = layout.frame;
  assert.deepEqual(
    layout.frame.signals.filter((lm) => !(segmentEnd <= lm.segmentStart)),
    [],
    'frame frame ends at or before each frame message starts',
  );

  const lastLoopMsg = itemAt(layout.frame.signals, -1);
  assert.ok(
    lastLoopMsg.segmentEnd <= layout.bottomLanesSegment.start,
    'last frame message ends at or before bottom lanes start',
  );
});
