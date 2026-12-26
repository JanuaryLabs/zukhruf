# A component enters the package only when it owns a behaviour

Status: Accepted 2026-12-26 (backlog #3197).

Decision-makers: Ezz, on the rule, the two components and their order (2026-12-26: "we need primitives and ones the can compose on top of each other").

Six repositories build 35 confirm dialogs by hand from the kit's `AlertDialog`: datahub, meddit, deepagents, blackboard, text2sql and factory. A pattern script counted them on 2026-12-26; nobody read each one.

- 25 of the 35 have a running state, and only 5 of them stop the dialog from closing while the action runs. In the others, the user can close the dialog before the action ends.
- 25 of the 35 hold only text and buttons. The other 10 hold more: an alert, a text area, badges or a list.

So the rule "the dialog stays open while the action runs" is what the dialogs need from a package. Their content is not the same.

## Decision

A component enters `@zukhruf/ui` only when it owns a behaviour. A component that only arranges others stays in the app.

- **`Confirm` owns a behaviour.** While `loading`, it refuses each request of the user to close. It gives `loading` to `Confirm.Cancel` and `Confirm.Action`, so the parts cannot disagree. The content is open: the title, the description and the layout stay the kit's, and this package does not export them again.
- **`ConfirmDialog` is the one exception.** It only arranges `Confirm` and the kit. Five repositories repeat that arrangement: text2sql, factory, virtual-care, education and cold-ambulance. It is built only from the public parts, so an app that needs more builds the same dialog from `Confirm`.
- **The app closes the dialog.** `Confirm.Action` does not, because only the app knows that the action succeeded.
- **The app can close the dialog at any time.** Base UI gives the reason `imperative-action` to a `close` of `actionsRef` or of a handle, and `Confirm` lets it through. An uncontrolled dialog has no other way to close after its action.

## Considered Options

- **One closed component with nine props.** It fits the 25 plain dialogs, and the other 10 stay built by hand, without the rule.
- **The whole mutation object as a prop, as text2sql has.** The package then knows the shape of React Query. `loading` and `onConfirm` say the same with no such type.
- **`loading` as a prop of `Confirm.Action`.** The root would not know that the action runs, so it could not refuse to close.

## Consequences

- An app that moves to `Confirm` gets a dialog that Escape does not close while the action runs. A user sees this.
- An action that never ends holds the dialog open. The app must end its `loading`, for example with a timeout.
- An empty state or a page header that only arranges other components does not enter this package.

## Confirmation

- `src/confirm/the-user-cannot-close-while-loading.test.ts` was red before the refusal: Escape closed the dialog, and `onOpenChange(false)` was called. It is green with it.
- `src/confirm-dialog/opens-with-the-focus-on-cancel.test.ts` was red without `initialFocus`: a link in the description got the focus. It is green with it.
- Base UI 1.9.0 does not change its state after `eventDetails.cancel()`: `setOpen` in `dialog/store/DialogStore.js` returns when `isCanceled` is true.
- Primer's [`ConfirmationDialog`](https://github.com/primer/react/blob/4dca8fd23d53c4b5686ac9302d999750942f2590/packages/react/src/ConfirmationDialog/ConfirmationDialog.tsx) also has a loading prop for its button (`confirmButtonLoading`), and it gives the first focus to Cancel when the action is dangerous.
