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

- Places: `Editable` in `src/editable.tsx`; deepagents `packages/devtool/host/ui/src/routes/scheduled.tsx` (`CommittingInput`, `CommittingTextarea`) and `apps/evals-web-runner/frontend/src/app/routes/suites/SuiteDetail.tsx` (the inline form with Save and Cancel).
- Same: a trimmed, changed value commits; SuiteDetail also cancels on Escape and focuses the field on mount.
- Differs: `scheduled.tsx` always shows a field and has no Escape and no focus return; SuiteDetail has Save and Cancel buttons.
- Why they stay: moving them is a change a user sees (the fields become text until clicked, the buttons go), and that change has no go. Backlog: #6124.
- Rule while they stay: a fix in `Editable` that also applies to them (trim, the unchanged cancel, Escape) is named in its commit, so a later move has the list.

**A mark that says the state of one thing.**

- Places: `StatusIndicator` in `src/status-indicator.tsx`, which is the home; text2sql `packages/features/data-sources/src/lib/StatusIndicator.tsx` (`StatusIndicator`) and `apps/v2/frontend/src/app/components/SettingsDialog.tsx` (`SyncStatus`); factory `apps/factory/web/src/app/routes/Layout/WorkspaceSidebar.tsx` (`STATUS_DOT`).
- Same: one state picks the color of a small mark beside or in place of a text.
- Differs: each copy draws a dot for every state, so only the color, a pulse or the text tells the states apart. text2sql `StatusIndicator` has three variants with fixed words, a glow and a tinted text; `SyncStatus` pulses while it syncs, tints its text and shows connected in the primary color; `STATUS_DOT` pulses while an app is created, has no text, and its `aria-label` is the raw state on a span with no role.
- Why they stay: the component is designed from other systems and not from the copies ([ADR 0002](./adr/0002-one-status-picks-the-shape-and-the-color.md)), and each copy moves in its own repository. Backlog: #10231.
- Rule while they stay: add no new copy. A fix in `StatusIndicator` that also applies to them is named in its commit, so the move has the list.
