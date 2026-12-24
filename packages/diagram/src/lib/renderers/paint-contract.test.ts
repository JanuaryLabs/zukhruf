import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';

import { Diagram, HtmlGraphDiagram, SvgGraphDiagram } from '@zukhruf/diagram';

import { compileGraph } from '../compiler/diagram-compile.ts';
import type {
  GraphLayout,
  NodeLayout,
  TextRun,
} from '../layouts/graph/graph-layout-result.ts';
import { layoutGraph } from '../layouts/graph/layout.ts';

function scene() {
  return [
    createElement(
      Diagram.Group,
      {
        key: 'edge',
        id: 'edge',
        label: 'Edge network',
        row: 0,
        col: 0,
        rowSpan: 1,
        colSpan: 2,
        ports: [{ id: 'in', side: 'top', label: 'IN' }],
      },
      createElement(
        Diagram.Box,
        {
          key: 'api',
          id: 'api',
          row: 0,
          col: 0,
          caption: 'Public API',
          captionFrame: true,
          ports: [{ id: 'http', side: 'left', label: 'HTTP' }],
        },
        'API',
      ),
      createElement(
        Diagram.Card,
        {
          key: 'vm',
          id: 'vm',
          row: 0,
          col: 1,
          icon: 'server',
          stack: 3,
          stackDirection: 'up-right',
          description: 'Runs jobs',
          items: ['32GB RAM', '4 cores'],
        },
        'VM',
      ),
    ),
    createElement(Diagram.Appliance, {
      key: 'router',
      id: 'router',
      row: 1,
      col: 0,
      caption: 'Router',
    }),
    createElement(
      Diagram.Connector,
      { key: 'tunnel', id: 'tunnel', row: 1, col: 1, icon: 'tunnel' },
      'Tunnel',
    ),
    createElement(
      Diagram.Marker,
      { key: 'repo', id: 'repo', row: 0, col: 2, icon: 'git' },
      'Git Repo',
    ),
    createElement(Diagram.Junction, { key: 'bus', id: 'bus', row: 1, col: 2 }),
    createElement(
      Diagram.Arrow,
      { key: 'api-vm', from: 'api', to: 'vm', labelFrame: true },
      'calls',
    ),
    createElement(Diagram.Arrow, {
      key: 'router-tunnel',
      from: 'router',
      to: 'tunnel',
      badgeIcon: 'tunnel',
      badgeLabel: 'Badge',
    }),
    createElement(Diagram.Arrow, {
      key: 'tunnel-bus',
      from: 'tunnel',
      to: 'bus',
    }),
    createElement(
      Diagram.Note,
      { key: 'note', id: 'note', row: 0, col: 3, target: 'repo' },
      'Owned by data',
    ),
  ];
}

function attributes(tag: string): Map<string, string> {
  return new Map(
    [...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(
      ([, name = '', value = '']) => [name, value],
    ),
  );
}

function openingTag(markup: string, element: string, attr: string, id: string) {
  const tag = markup.match(
    new RegExp(
      `<${element} [^>]*\\b${attr}="${id.replaceAll('>', '&gt;')}"[^>]*>`,
    ),
  );
  assert.ok(tag, `${element}[${attr}="${id}"] should render`);
  return attributes(tag[0]);
}

function numberAttr(tag: Map<string, string>, name: string) {
  const value = tag.get(name);
  if (value === undefined) throw new Error(`The tag does not set ${name}`);
  return Number(value);
}

function nodeLayout(layout: GraphLayout, id: string): NodeLayout {
  const node = layout.nodes.find((candidate) => candidate.node.id === id);
  assert.ok(node, `the layout should hold node ${id}`);
  return node;
}

function firstRun(runs: TextRun[] | undefined, what: string): TextRun {
  const [run] = runs ?? [];
  assert.ok(run, `the layout should hold text for ${what}`);
  return run;
}

/**
 * The html output places an element with a class that reads a custom property
 * it sets on the same element: inset-s-(--dgm-x) with --dgm-x:12px, the left
 * edge inside the layer's dir="ltr".
 */
const PLACEMENT = {
  left: ['inset-s-(--dgm-x)', '--dgm-x'],
  top: ['top-(--dgm-y)', '--dgm-y'],
  width: ['w-(--dgm-w)', '--dgm-w'],
  height: ['h-(--dgm-h)', '--dgm-h'],
} as const;

function px(tag: string, property: keyof typeof PLACEMENT): number {
  const [utility, variable] = PLACEMENT[property];
  const classes = /\bclass="([^"]*)"/.exec(tag)?.[1]?.split(' ') ?? [];
  assert.ok(
    classes.includes(utility),
    `${tag} should set ${property} with ${utility}`,
  );
  const value = tag.match(
    new RegExp(`style="(?:[^"]*;)?${variable}:(-?[\\d.]+)px`),
  );
  assert.ok(value, `${tag} should set ${variable}`);
  return Number(value[1]);
}

function htmlNodeBox(markup: string, id: string) {
  const div = markup.match(new RegExp(`<div data-diagram-node="${id}"[^>]*>`));
  assert.ok(div, `html node ${id} should render`);
  const [tag] = div;
  return {
    x: px(tag, 'left'),
    y: px(tag, 'top'),
    w: px(tag, 'width'),
    h: px(tag, 'height'),
  };
}

/** The path of each edge of the layout, as the markup draws it. */
function edgePaths(markup: string, layout: GraphLayout) {
  return layout.edges.map(({ edge }) => {
    const id = `${edge.from}->${edge.to}`;
    return {
      id,
      d: openingTag(markup, 'path', 'data-diagram-edge', id).get('d'),
    };
  });
}

function layoutPaths(layout: GraphLayout) {
  return layout.edges.map(({ edge, d }) => ({
    id: `${edge.from}->${edge.to}`,
    d,
  }));
}

function htmlRunPosition(markup: string, text: string) {
  const span = markup.match(
    new RegExp(`(<span [^>]*>)<span dir="auto">${text}</span></span>`),
  );
  assert.ok(span, `the html output should draw "${text}"`);
  const [, run = ''] = span;
  return { x: px(run, 'left'), y: px(run, 'top') };
}

function textPoint(tag: Map<string, string>) {
  return { x: numberAttr(tag, 'x'), y: numberAttr(tag, 'y') };
}

test('the svg output paints every box, text run and edge path at the position its GraphLayout holds', () => {
  // Arrange
  const children = scene();
  const layout = layoutGraph(compileGraph(children));

  // Act
  const svg = render(
    createElement(SvgGraphDiagram, {
      title: 'paint contract',
      defaultMode: 'static',
      children,
    }),
  );

  // Assert
  const { viewBox } = layout;
  assert.equal(
    attributes(svg.match(/<svg [^>]*>/)?.[0] ?? '').get('viewBox'),
    `${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`,
  );
  const ids = ['api', 'vm', 'tunnel', 'repo'];
  assert.deepEqual(
    ids.map((id) => {
      const rect = openingTag(svg, 'rect', 'data-diagram-node', id);
      return {
        x: numberAttr(rect, 'x'),
        y: numberAttr(rect, 'y'),
        w: numberAttr(rect, 'width'),
        h: numberAttr(rect, 'height'),
      };
    }),
    ids.map((id) => nodeLayout(layout, id).box),
  );
  const vm = nodeLayout(layout, 'vm');
  vm.frames.forEach((frame, i) => {
    const rect = openingTag(
      svg,
      'rect',
      'data-diagram-node-stack',
      `vm:${i + 1}`,
    );
    assert.deepEqual(
      {
        x: numberAttr(rect, 'x'),
        y: numberAttr(rect, 'y'),
        w: numberAttr(rect, 'width'),
        h: numberAttr(rect, 'height'),
      },
      frame,
    );
  });
  const description = vm.text.find((run) => run.text === 'Runs jobs');
  assert.ok(description);
  assert.deepEqual(
    textPoint(openingTag(svg, 'text', 'data-diagram-node-description', 'vm')),
    { x: description.x, y: description.y },
  );
  const api = nodeLayout(layout, 'api');
  const caption = firstRun(api.caption?.text, 'the api caption');
  assert.deepEqual(
    textPoint(openingTag(svg, 'text', 'data-diagram-node-caption', 'api')),
    { x: caption.x, y: caption.y },
  );
  const port = api.ports.find(({ id }) => id === 'http');
  assert.ok(port);
  const portGroup = svg.match(
    /<g data-diagram-port="api:http"[^>]*><circle ([^>]*)>/,
  );
  assert.ok(portGroup, 'the api port should render');
  const [, circleAttributes = ''] = portGroup;
  const circle = attributes(circleAttributes);
  assert.deepEqual(
    { x: numberAttr(circle, 'cx'), y: numberAttr(circle, 'cy') },
    port.point,
  );
  const repo = nodeLayout(layout, 'repo');
  assert.deepEqual(
    textPoint(openingTag(svg, 'text', 'data-diagram-marker-label', 'repo')),
    { x: firstRun(repo.text, 'repo').x, y: firstRun(repo.text, 'repo').y },
  );
  const tunnel = nodeLayout(layout, 'tunnel');
  assert.deepEqual(
    textPoint(
      openingTag(svg, 'text', 'data-diagram-connector-label', 'tunnel'),
    ),
    {
      x: firstRun(tunnel.text, 'tunnel').x,
      y: firstRun(tunnel.text, 'tunnel').y,
    },
  );
  const routerBody = nodeLayout(layout, 'router').appliance?.body ?? [];
  assert.equal(
    openingTag(svg, 'path', 'data-diagram-appliance-body', 'router').get('d'),
    `${routerBody.map((point, i) => `${i === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' ')} Z`,
  );
  const group = layout.groups.find(({ group: { id } }) => id === 'edge');
  assert.ok(group);
  assert.deepEqual(
    textPoint(openingTag(svg, 'text', 'data-diagram-group-label', 'edge')),
    {
      x: firstRun(group.label, 'the group').x,
      y: firstRun(group.label, 'the group').y,
    },
  );
  assert.deepEqual(edgePaths(svg, layout), layoutPaths(layout));
  const labelled = layout.edges.flatMap(({ edge, label }) =>
    label === undefined
      ? []
      : [{ id: `${edge.from}->${edge.to}`, text: label.text }],
  );
  assert.ok(labelled.length > 0, 'the scene has an edge with a label');
  assert.deepEqual(
    labelled.map(({ id }) =>
      textPoint(openingTag(svg, 'text', 'data-diagram-edge-label', id)),
    ),
    labelled.map(({ id, text }) => {
      const { x, y } = firstRun(text, id);
      return { x, y };
    }),
  );
  const [leader] = layout.leaders;
  assert.ok(leader, 'the note should have a leader');
  assert.equal(
    openingTag(svg, 'path', 'data-diagram-note-leader', 'note').get('d'),
    leader.d,
  );
  const note = firstRun(nodeLayout(layout, 'note').text, 'the note');
  assert.deepEqual(
    textPoint(openingTag(svg, 'text', 'data-diagram-note', 'note')),
    { x: note.x, y: note.y },
  );
});

test('the html output places each node box and text run at the position its GraphLayout holds, as the svg output does', () => {
  // Arrange
  const children = scene();
  const layout = layoutGraph(compileGraph(children));

  // Act
  const html = render(
    createElement(HtmlGraphDiagram, {
      title: 'paint contract',
      defaultMode: 'static',
      children,
    }),
  );

  // Assert
  const nodes = ['api', 'vm'].map((id) => nodeLayout(layout, id));
  assert.deepEqual(
    nodes.map(({ node }) => htmlNodeBox(html, node.id)),
    nodes.map(({ box }) => box),
  );
  const runs = nodes.flatMap(({ text }) => text);
  assert.ok(runs.length >= 2, 'each node has a text run');
  assert.deepEqual(
    runs.map((run) => htmlRunPosition(html, run.text)),
    runs.map(({ bounds }) => ({ x: bounds.x, y: bounds.y })),
  );
  assert.deepEqual(edgePaths(html, layout), layoutPaths(layout));
});
