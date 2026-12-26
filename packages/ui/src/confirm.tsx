import { type ComponentProps, type ReactNode, createContext, use } from 'react';

import { AlertDialog, AlertDialogCancel } from '@zukhruf/shadcn';

import { TheButton, type TheButtonProps } from './the-button.tsx';

export interface ConfirmProps extends ComponentProps<typeof AlertDialog> {
  /**
   * The action runs. The user cannot close the dialog, Cancel is disabled and
   * the action shows its loading state.
   * @default false
   */
  loading?: boolean;
}

/** The `loading` of the root, or null outside a root. */
const ConfirmContext = createContext<boolean | null>(null);

function useConfirmLoading(part: string): boolean {
  const loading = use(ConfirmContext);
  if (loading === null) {
    throw new Error(`<Confirm.${part}> must be rendered inside <Confirm>`);
  }
  return loading;
}

/**
 * An `AlertDialog` that asks before an action, and that the user cannot close
 * while the action runs. The content is made of the kit's own parts.
 */
export function Confirm({
  loading = false,
  onOpenChange,
  ...props
}: ConfirmProps): ReactNode {
  return (
    <ConfirmContext value={loading}>
      <AlertDialog
        {...props}
        onOpenChange={(open, eventDetails) => {
          // `imperative-action` is the host's own call: `close` of `actionsRef`
          // or of a handle, the way a host closes an uncontrolled dialog. A
          // host calls it when the action succeeds, before `loading` is false.
          if (!open && loading && eventDetails.reason !== 'imperative-action') {
            eventDetails.cancel();
            return;
          }
          onOpenChange?.(open, eventDetails);
        }}
      />
    </ConfirmContext>
  );
}

/** Closes the dialog. Disabled while loading. */
function ConfirmCancel({
  disabled = false,
  ...props
}: ComponentProps<typeof AlertDialogCancel>): ReactNode {
  const loading = useConfirmLoading('Cancel');
  return <AlertDialogCancel {...props} disabled={disabled || loading} />;
}

/** Starts the action. It does not close the dialog: the host does, when the action succeeds. */
function ConfirmAction(props: Omit<TheButtonProps, 'loading'>): ReactNode {
  const loading = useConfirmLoading('Action');
  return <TheButton {...props} loading={loading} />;
}

Confirm.Cancel = ConfirmCancel;
Confirm.Action = ConfirmAction;
