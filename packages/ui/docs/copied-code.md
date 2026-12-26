# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## In two places

**The members of a clock.**

- Places: `UiClock` in `src/clock.tsx`, and `WallClock` in `packages/async/src/clock.ts`.
- Same: `setTimeout`, `clearTimeout`, `performance.now()` and `Date.now()`.
- Differs: `UiClock` also has `setInterval` and `clearInterval`.
- Why it stays: [ADR 0001](./adr/0001-a-component-gets-the-clock-from-a-required-provider.md). A UI extension can not import `@zukhruf/async`, and each type is structural.
- Backlog: #4102. A third place is the time to decide.

## In other repositories

**Inline editing of a text value: draft, trim, commit a changed value, cancel otherwise.**

- Places: `Editable` in `src/editable.tsx`; deepagents `packages/devtool/host/ui/src/routes/scheduled.tsx` (`CommittingInput`, `CommittingTextarea`).
- Same: a changed value commits trimmed, and an empty one does not commit.
- Differs: `scheduled.tsx` always shows a field and has no Escape and no focus return. It compares the value before it trims, so a value that got only a space around it commits too.
- Why they stay: moving them is a change a user sees (the fields become text until clicked), and that change has no go. Backlog: #6124.
- Rule while they stay: a fix in `Editable` that also applies to them (trim, the unchanged cancel) is named in its commit, so a later move has the list.

**A dialog that asks before an action.**

- Places: `ConfirmDialog` in `src/confirm-dialog.tsx`, which is the home; text2sql `packages/stdlib/ui/src/lib/ConfirmDialog.tsx`; factory `apps/factory/web/src/components/ConfirmDialog.tsx`.
- Same: a title, a description, Cancel and an action that is destructive by default. The user cannot close the dialog while the action runs, and an error shows in it.
- Differs: both copies take the whole mutation object (`mutate`, `isPending`, `error`) and turn its error into a message with `errorToFormIssue`; the home takes `loading`, `error` and `onConfirm`. Both have the fixed text "Cancel", the default action text "Confirm" and a `pendingLabel` that replaces the text while the action runs. Both color the action with classes of their own, and not with the `destructive` variant of the kit. Neither sets the first focus, so a link in the description gets it. The description of text2sql is in a `<p>`; factory uses a `<div>`, as the home does.
- Why they stay: each copy moves in its own repository. Backlog: #3197.
- Rule while they stay: add no new copy. A fix in `ConfirmDialog` that also applies to them is named in its commit, so the move has the list.

**A mark that says the state of one thing.**

- Places: `StatusIndicator` in `src/status-indicator.tsx`, which is the home; text2sql `packages/features/data-sources/src/lib/StatusIndicator.tsx` (`StatusIndicator`) and `apps/v2/frontend/src/app/components/SettingsDialog.tsx` (`SyncStatus`); factory `apps/factory/web/src/app/routes/Layout/WorkspaceSidebar.tsx` (`STATUS_DOT`).
- Same: one state picks the color of a small mark beside or in place of a text.
- Differs: each copy draws a dot for every state, so only the color, a pulse or the text tells the states apart. text2sql `StatusIndicator` has three variants with fixed words, a glow and a tinted text; `SyncStatus` pulses while it syncs, tints its text and shows connected in the primary color; `STATUS_DOT` pulses while an app is created, has no text, and its `aria-label` is the raw state on a span with no role.
- Why they stay: the component is designed from other systems and not from the copies ([ADR 0002](./adr/0002-one-status-picks-the-shape-and-the-color.md)), and each copy moves in its own repository. Backlog: #10231.
- Rule while they stay: add no new copy. A fix in `StatusIndicator` that also applies to them is named in its commit, so the move has the list.
