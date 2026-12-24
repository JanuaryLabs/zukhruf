import type { Glob, RelativePath, Stage } from './stage.ts';

export type GraphNode =
  | {
      readonly kind: 'stage';
      readonly name: string;
      readonly trigger: Stage['trigger'];
    }
  | { readonly kind: 'file'; readonly path: RelativePath | Glob };

export type GraphEdge = {
  readonly from: GraphNode;
  readonly to: GraphNode;
  readonly role: 'reads' | 'writes';
};

// The stages in run order and the files between them: a stage writes each
// output's node, and reads from the node of each output that its input
// overlaps, or from the input's own node when no stage writes it.
export class StageGraph {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];

  constructor(nodes: readonly GraphNode[], edges: readonly GraphEdge[]) {
    this.nodes = nodes;
    this.edges = edges;
  }

  // A Mermaid flowchart, top down. The shapes are the flowchart symbols of
  // ISO 5807 that Mermaid draws: a process is a rectangle, a manual operation
  // an inverted trapezoid (Mermaid's `manual` shape), and data a parallelogram
  // (Mermaid's `in-out` shape).
  toMermaid(): string {
    const ids = new Map<GraphNode, string>();
    const lines = ['flowchart TD'];
    for (const node of this.nodes) {
      const id = node.kind === 'stage' ? `s${ids.size}` : `f${ids.size}`;
      ids.set(node, id);
      lines.push(`  ${id}${shape(node)}`);
    }
    const idOf = (node: GraphNode): string => {
      const id = ids.get(node);
      if (id === undefined)
        throw new Error('An edge joins a node that the graph does not hold');
      return id;
    };
    for (const edge of this.edges)
      lines.push(`  ${idOf(edge.from)} --> ${idOf(edge.to)}`);
    return lines.join('\n');
  }
}

function shape(node: GraphNode): string {
  if (node.kind === 'file') return `[/"${label(fileLabel(node.path))}"/]`;
  return node.trigger === 'manual'
    ? `[\\"${label(node.name)}"/]`
    : `["${label(node.name)}"]`;
}

function fileLabel(path: RelativePath | Glob): string {
  if (typeof path === 'string') return path;
  return [path.glob, ...(path.exclude ?? []).map((x) => `except ${x}`)].join(
    ' ',
  );
}

// Mermaid reads `#name;` in a quoted label as an entity code, and ends the
// label at a double quote.
function label(text: string): string {
  return text
    .replaceAll('#', '#35;')
    .replaceAll('"', '#quot;')
    .replaceAll('<', '#lt;')
    .replaceAll('>', '#gt;');
}
