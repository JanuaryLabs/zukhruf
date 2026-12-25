import type { PropsWithChildren, ReactNode } from 'react';

import type {
  DiagramEdge,
  DiagramGroup,
  DiagramLane,
  DiagramNode,
  DiagramNodeContent,
  DiagramNodeIcon as DiagramNodeIconName,
  DiagramPaper,
  DiagramSignal,
  DiagramSignalBox,
  DiagramTextColor,
  DiagramViewport,
} from '../model/diagram-ir.ts';
import type {
  DiagramAccent,
  DiagramMode,
  DiagramStylePreset,
} from './chrome/index.ts';

export type DiagramProps = {
  title: string | string[];
  children: ReactNode;
  defaultMode?: DiagramMode;
  controls?: boolean;
  showHeader?: boolean;
  className?: string;
  corner?: ReactNode;
  accent?: DiagramAccent;
  stylePreset?: DiagramStylePreset;
  viewport?: DiagramViewport;
  paper?: DiagramPaper;
};

/** The grid area every node primitive takes: whole cells, with spans of at least 1. */
export type DiagramCellProps = Pick<
  DiagramNode,
  'id' | 'rowSpan' | 'colSpan'
> & {
  row: number;
  col: number;
};

export type DiagramCaptionProps = Pick<
  DiagramNode,
  'caption' | 'captionSide' | 'captionFrame' | 'captionColor'
>;

export type DiagramNodeProps = PropsWithChildren<
  DiagramCellProps &
    DiagramCaptionProps &
    Pick<
      DiagramNode,
      | 'frame'
      | 'textColor'
      | 'tone'
      | 'texture'
      | 'accent'
      | 'description'
      | 'items'
      | 'icon'
      | 'ports'
      | 'hidden'
      | 'stack'
      | 'stackDirection'
    >
>;

export type DiagramJunctionProps = PropsWithChildren<
  DiagramCellProps &
    DiagramCaptionProps &
    Pick<DiagramNode, 'textColor' | 'accent' | 'tone' | 'hidden'>
>;

export type DiagramConnectorProps = PropsWithChildren<
  DiagramCellProps &
    DiagramCaptionProps &
    Pick<
      DiagramNode,
      'textColor' | 'accent' | 'tone' | 'texture' | 'icon' | 'ports'
    >
>;

export type DiagramApplianceProps = PropsWithChildren<
  DiagramCellProps &
    DiagramCaptionProps &
    Pick<
      DiagramNode,
      | 'textColor'
      | 'accent'
      | 'tone'
      | 'texture'
      | 'ports'
      | 'appliancePorts'
      | 'antenna'
    >
>;

/** A frameless text in a cell; with a target, a leader runs from it to that node or group. */
export type DiagramNoteProps = PropsWithChildren<
  DiagramCellProps & Pick<DiagramNode, 'target'>
>;

export type DiagramEdgeProps = PropsWithChildren<
  Omit<DiagramEdge, 'label' | 'badgeLabel'> & {
    badgeLabel?: string | string[];
  }
>;

export type DiagramGroupProps = PropsWithChildren<
  Pick<
    DiagramGroup,
    | 'id'
    | 'labelAlign'
    | 'labelSide'
    | 'accent'
    | 'tone'
    | 'texture'
    | 'frame'
    | 'fill'
    | 'ports'
    | 'row'
    | 'col'
    | 'rowSpan'
    | 'colSpan'
    | 'titleBand'
    | 'dividers'
  > & {
    label?: string | string[];
  }
>;

/** The engine cannot measure React content, so the author gives the size of the box it reserves. */
export type DiagramContentProps = {
  size: DiagramNodeContent['size'];
  children: ReactNode;
};

export type DiagramLineProps = PropsWithChildren<{
  textColor?: DiagramTextColor;
  fontWeight?: number;
}>;

export type DiagramLaneProps = PropsWithChildren<
  Pick<DiagramLane, 'id' | 'accent'>
>;

export type DiagramSignalProps = PropsWithChildren<
  Omit<DiagramSignal, 'label' | 'boxed'> & {
    boxed?: boolean | DiagramSignalBox;
  }
>;

export type DiagramFrameProps = PropsWithChildren<{
  label: string;
}>;

export type DiagramMarkerProps = DiagramNodeProps & {
  icon: DiagramNodeIconName;
};
