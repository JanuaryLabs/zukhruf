import { type ReactNode, useRef } from 'react';

import {
  Alert,
  AlertDescription,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@zukhruf/shadcn';

import { Confirm } from './confirm.tsx';

export interface ConfirmDialogProps {
  open: boolean;
  /** Called with false when the user closes the dialog. Not called while loading, and not by the action. */
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  /** Text or block content: it is in a `<div>`. */
  description: ReactNode;
  /** The text of the button that starts the action, for example "Delete". */
  confirmLabel: ReactNode;
  /** @default 'Cancel' */
  cancelLabel?: ReactNode;
  /** @default 'destructive' */
  variant?: 'destructive' | 'default';
  /**
   * The action runs, and the user cannot close the dialog.
   * @default false
   */
  loading?: boolean;
  /** Why the action failed. It shows in the dialog, and a screen reader announces it. */
  error?: ReactNode;
  /** Starts the action. The host closes the dialog when the action succeeds. */
  onConfirm: () => void;
}

/**
 * A `Confirm` with a title, a description and two buttons. For other content,
 * build the dialog from `Confirm` and the parts of the kit.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  variant = 'destructive',
  loading = false,
  error,
  onConfirm,
}: ConfirmDialogProps): ReactNode {
  // Base UI focuses the first tabbable element, which can be a link in the
  // description.
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Confirm
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      loading={loading}
    >
      <AlertDialogContent initialFocus={cancelRef}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription render={<div />}>
            {description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {Boolean(error) && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <AlertDialogFooter>
          <Confirm.Cancel ref={cancelRef}>{cancelLabel}</Confirm.Cancel>
          <Confirm.Action variant={variant} onClick={() => onConfirm()}>
            {confirmLabel}
          </Confirm.Action>
        </AlertDialogFooter>
      </AlertDialogContent>
    </Confirm>
  );
}
