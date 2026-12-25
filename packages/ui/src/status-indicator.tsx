import type { ComponentProps, ReactElement, ReactNode } from 'react';

/** Each status has one shape and one color. No two share a shape. */
export type Status =
  /** It worked, or it is up to date: a check. */
  | 'success'
  /** It works, but it needs attention: a filled triangle with an exclamation mark. */
  | 'warning'
  /** It failed: a filled circle with a cross. */
  | 'error'
  /** It runs now: an open arc that turns. */
  | 'in-progress'
  /** Known, and neither good nor bad (idle, waiting, paused): a small solid dot. */
  | 'neutral'
  /** Switched off: a hollow ring. */
  | 'off'
  /** Nobody has a reading: a short dash. */
  | 'unknown';

export type StatusIndicatorSpanProps = Omit<
  ComponentProps<'span'>,
  'children' | 'role' | 'aria-label' | 'aria-labelledby' | 'aria-hidden'
>;

/** The text is shown and read. The mark itself is hidden from a screen reader. */
export interface StatusIndicatorWithText extends StatusIndicatorSpanProps {
  status: Status;
  children: Exclude<ReactNode, boolean | null | undefined>;
  /** Set it when this one text changes while the user watches. */
  role?: 'status';
  'aria-label'?: never;
}

/** Only the mark is shown. It is an image with this name. */
export interface StatusIndicatorMarkOnly extends StatusIndicatorSpanProps {
  status: Status;
  'aria-label': string;
  children?: never;
  role?: never;
}

export type StatusIndicatorProps =
  StatusIndicatorWithText | StatusIndicatorMarkOnly;

// Drawn here, not taken from lucide-react: it has no filled shape with a
// cut-out, and a cut-out shows the surface below, whatever its color is.
// The color is in `fill` or `stroke`, not in `color`: a focused menu item of the
// kit sets the `color` of each element in it, and the mark keeps its own.
const MARKS: Record<Status, { className: string; shape: ReactElement }> = {
  success: {
    className: 'stroke-success',
    shape: <path d="M2.75 8.75 6.25 12.25 13.25 4.25" />,
  },
  warning: {
    className: 'fill-warning',
    shape: (
      <path
        fillRule="evenodd"
        d="M6.7 2.25a1.5 1.5 0 0 1 2.6 0l5.5 9.5a1.5 1.5 0 0 1-1.3 2.25h-11a1.5 1.5 0 0 1-1.3-2.25ZM7.1 5.25v4.25h1.8V5.25ZM7.1 10.75v1.8h1.8v-1.8Z"
      />
    ),
  },
  error: {
    className: 'fill-destructive',
    shape: (
      <path
        fillRule="evenodd"
        d="M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1ZM8 6.75 6 4.75 4.75 6 6.75 8 4.75 10 6 11.25 8 9.25 10 11.25 11.25 10 9.25 8 11.25 6 10 4.75Z"
      />
    ),
  },
  'in-progress': {
    className: 'stroke-primary motion-safe:animate-spin',
    shape: <path d="M8 2a6 6 0 1 0 6 6" />,
  },
  neutral: {
    className: 'fill-muted-foreground',
    shape: <circle cx="8" cy="8" r="3" />,
  },
  off: {
    className: 'stroke-muted-foreground',
    shape: <circle cx="8" cy="8" r="5" />,
  },
  unknown: {
    className: 'stroke-muted-foreground',
    shape: <path d="M4 8h8" />,
  },
};

/**
 * A small mark that says what state one thing is in, with its text or its
 * accessible name. The `status` picks the shape and the color together.
 *
 * @example
 * // With text: the text is read, the mark is hidden
 * <StatusIndicator status="success">Connected</StatusIndicator>
 *
 * @example
 * // The mark only: an image with this name
 * <StatusIndicator status="off" aria-label="Off" />
 *
 * @example
 * // As a pill
 * <Badge variant="outline">
 *   <StatusIndicator status="error">Failed</StatusIndicator>
 * </Badge>
 */
export function StatusIndicator({
  status,
  children,
  role,
  'aria-label': name,
  ...props
}: StatusIndicatorProps): ReactElement {
  const { className, shape } = MARKS[status];
  return (
    <span
      {...props}
      data-slot="status-indicator"
      data-status={status}
      role={name === undefined ? role : 'img'}
      aria-label={name}
    >
      <span data-slot="status-indicator-mark" aria-hidden="true">
        <svg
          viewBox="0 0 16 16"
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={className}
        >
          {shape}
        </svg>
      </span>
      {children}
    </span>
  );
}
