export {
  Diagram,
  type DiagramAccent,
  type DiagramApplianceProps,
  type DiagramCaptionProps,
  type DiagramCellProps,
  type DiagramConnectorProps,
  type DiagramContentProps,
  type DiagramEdgeProps,
  type DiagramEffects,
  type DiagramFrameProps,
  type DiagramGroupProps,
  type DiagramJunctionProps,
  type DiagramLaneProps,
  type DiagramLineProps,
  type DiagramMarkerProps,
  type DiagramMode,
  type DiagramNodeProps,
  type DiagramNoteProps,
  type DiagramPaper,
  type DiagramProps,
  type DiagramSignalProps,
  type DiagramStackDirection,
  type DiagramStylePreset,
  type DiagramViewport,
} from './lib/react/Diagram.tsx';
export {
  SvgGraphDiagram,
  type SvgGraphDiagramProps,
} from './lib/renderers/svg/graph-svg.tsx';
export {
  SvgTimelineDiagram,
  type SvgTimelineDiagramProps,
} from './lib/renderers/svg/timeline-svg.tsx';
export {
  CanvasGraphDiagram,
  type CanvasGraphDiagramProps,
} from './lib/renderers/canvas/graph-canvas.tsx';
export {
  HtmlGraphDiagram,
  type HtmlGraphDiagramProps,
} from './lib/renderers/html/graph-html.tsx';
export { layoutGraph } from './lib/layouts/graph/layout.ts';
export type {
  EdgeLabelLayout,
  EdgeLayout,
  GraphLayout,
  GroupLayout,
  LeaderLayout,
  NodeLayout,
  PortLayout,
  TextAnchor,
  TextRun,
} from './lib/layouts/graph/graph-layout-result.ts';
export type { Font, FontFace, FontWeight } from './lib/layouts/text/font.ts';
export type { PrimitiveComponent } from './lib/compiler/diagram-compile.ts';
export type {
  Box,
  DiagramEdge,
  DiagramEdgeDirection,
  DiagramEdgeLayer,
  DiagramEdgeLineStyle,
  DiagramEdgeWeight,
  DiagramFrameElement,
  DiagramGraphIR,
  DiagramGroup,
  DiagramLabelAlign,
  DiagramLabelLine,
  DiagramLane,
  DiagramMarker,
  DiagramNode,
  DiagramNodeContent,
  DiagramNodeIcon,
  DiagramNodePort,
  DiagramPaperFill,
  DiagramSide,
  DiagramSignal,
  DiagramSignalBox,
  DiagramTextColor,
  DiagramTexture,
  DiagramTimelineSpec,
  DiagramTone,
  DiagramViewportFit,
  Point,
} from './lib/model/diagram-ir.ts';
