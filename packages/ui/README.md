# @zukhruf/ui

React components for apps that use [`@zukhruf/shadcn`](../shadcn). This package is a UI extension: it does not ship its own copy of `@zukhruf/shadcn`. The app installs `@zukhruf/shadcn`, sets its theme, and imports its stylesheet. A component of this package that builds on `@zukhruf/shadcn` (`TheButton`, `Confirm`, `ConfirmDialog`) then uses the same copy and the same theme. `Editable` and `StatusIndicator` use none of its components, only its theme.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Install

```sh
npm i @zukhruf/ui @zukhruf/shadcn
```

The peer dependencies are `@zukhruf/shadcn`, `react` 19, `react-dom` 19 and `tailwindcss` 4.3 or later. Install `@zukhruf/shadcn` yourself. npm does not install it for you when `legacy-peer-deps` is set. The other dependencies, `cn` and `lucide-react`, install with the package.

## Use it

Import the stylesheets in the Tailwind CSS file of the app, after Tailwind. Import `@zukhruf/shadcn/styles.css` first, then `@zukhruf/ui/styles.css`:

```css
@import 'tailwindcss';
@import '@zukhruf/shadcn/styles.css';
@import '@zukhruf/ui/styles.css';
```

Obey two rules:

- **Use a plain `@import`.** Do not add `layer(…)` to the import. The stylesheet holds an `@source` rule, and Tailwind CSS refuses an `@source` rule in a layer.
- **Do not add an `@source` for the package.** The stylesheet registers its own `dist` folder. Tailwind CSS then finds the classes of the components.

## TheButton

`TheButton` is a `Button` of `@zukhruf/shadcn` with a loading state, an icon and a tooltip. It needs a `ClockProvider` above it, see [The clock](#the-clock). Its props are the exported `TheButtonProps`: each prop of `Button`, for example `variant`, `size` and `onClick`, and these:

| Prop      | Type                         | Default       | What it does                                                                                                                           |
| --------- | ---------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `loading` | `boolean`                    |               | Disables the button, which keeps the keyboard focus. After `delay`, it shows a spinner in place of the icon.                           |
| `delay`   | `number`                     | `300`         | The time in milliseconds from the start of `loading` to the spinner. A short load ends before the spinner shows, so it does not flash. |
| `icon`    | `ReactNode` or a Lucide icon |               | The icon before the text. Give an element, for example `<Save />`, or a Lucide component, for example `Save`.                          |
| `tooltip` | `string`                     |               | The text of a tooltip that shows when the user hovers over or focuses the button.                                                      |
| `spinner` | `ReactNode`                  | `<Spinner />` | The indicator that shows while loading. The default is the `Spinner` of `@zukhruf/shadcn`.                                             |

```tsx
import { Settings, Trash } from 'lucide-react';

import { TheButton } from '@zukhruf/ui';

export function Toolbar({
  deleting,
  onDelete,
}: {
  deleting: boolean;
  onDelete(): void;
}) {
  return (
    <>
      <TheButton
        variant="destructive"
        icon={Trash}
        loading={deleting}
        onClick={onDelete}
      >
        Delete
      </TheButton>
      <TheButton
        size="icon"
        variant="outline"
        icon={Settings}
        tooltip="Open settings"
      />
    </>
  );
}
```

With `size="icon"` (or another `icon-*` size), the button shows only the icon, and the spinner takes its place while loading. Give a `tooltip` to an icon button, so the user can know what it does.

While loading, the button looks disabled and ignores a click, Enter and Space, but it keeps the keyboard focus. A user who starts a command from the keyboard stays on the button, also when the command fails. The button then has `aria-disabled` and not the `disabled` attribute, because a browser takes the focus away from an element that gets that attribute. For this, give `loading` without `disabled`: with `disabled`, the button has the attribute and loses the focus. To choose yourself, give `focusableWhenDisabled`, a prop of the Base UI `Button`; your value replaces the one of `loading`.

While loading, the name of the button stays its label, for example "Save", and a screen reader reads the button as disabled. The spinner is hidden from screen readers (`aria-hidden`), also when you give your own `spinner`, so its label does not join the name of the button. MUI, Mantine and Radix Themes name a disabled loading button the same way.

The spinner is in the page only while it shows and while it slides out (300 ms), so an idle button runs no animation. A spinner that only opacity hides keeps turning, and Chromium draws it: about 12% of a CPU core for one idle button.

## Confirm

`Confirm` asks the user before an action, for example a delete. It is the `AlertDialog` of `@zukhruf/shadcn` with one more prop, `loading`: while the action runs, the user cannot close the dialog. The title, the description and the layout stay parts of the kit, so the dialog can hold what you want, for example a text field or a list. `Confirm.Action` is a `TheButton`, so it needs a `ClockProvider` above it, see [The clock](#the-clock).

```tsx
import {
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@zukhruf/shadcn';
import { Confirm } from '@zukhruf/ui';

export function DeleteVendor({
  open,
  setOpen,
  deleting,
  onDelete,
}: {
  open: boolean;
  setOpen(open: boolean): void;
  deleting: boolean;
  onDelete(): void;
}) {
  return (
    <Confirm open={open} onOpenChange={setOpen} loading={deleting}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete vendor?</AlertDialogTitle>
          <AlertDialogDescription>
            Linked invoices are kept.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Confirm.Cancel>Cancel</Confirm.Cancel>
          <Confirm.Action variant="destructive" onClick={onDelete}>
            Delete
          </Confirm.Action>
        </AlertDialogFooter>
      </AlertDialogContent>
    </Confirm>
  );
}
```

```ts
export interface ConfirmProps extends ComponentProps<typeof AlertDialog> {
  /** @default false */
  loading?: boolean;
}

export function Confirm(props: ConfirmProps): ReactNode;
export namespace Confirm {
  function Cancel(props: ComponentProps<typeof AlertDialogCancel>): ReactNode;
  function Action(props: Omit<TheButtonProps, 'loading'>): ReactNode;
}
```

| Event                                                | Not loading                                            | Loading                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Escape, or a click on `Confirm.Cancel`               | The dialog closes, and `onOpenChange(false)` is called | Nothing. `onOpenChange` is not called, and `Confirm.Cancel` is disabled              |
| A click on `Confirm.Action`                          | Its `onClick` is called. The dialog stays open         | Nothing. The button keeps the keyboard focus and shows its spinner after the `delay` |
| The app sets `open={false}`                          | The dialog closes                                      | The dialog closes                                                                    |
| The app calls `close` of `actionsRef` or of a handle | The dialog closes, and `onOpenChange(false)` is called | The dialog closes, and `onOpenChange(false)` is called                               |

**The app closes the dialog when the action succeeds.** `Confirm.Action` never closes it, so a failed action leaves the dialog open, and the app can show the error in it. An uncontrolled dialog with an `AlertDialogTrigger` works too: the app closes it with the `close` of the `actionsRef` prop.

**Give `loading` to `Confirm`, not to `Confirm.Action`.** The type of `Confirm.Action` refuses it. Do not give `disabled` for the time of the action: a disabled button loses the keyboard focus, see [TheButton](#thebutton).

Each part throws `<Confirm.Cancel> must be rendered inside <Confirm>` (or `<Confirm.Action>`) outside a root.

## ConfirmDialog

`ConfirmDialog` is a `Confirm` that is ready to use, for the plain case: a title, a description and two buttons. For other content, build the dialog from [`Confirm`](#confirm). It needs a `ClockProvider` above it too.

| Prop           | Type                         | Default         | What it does                                                                                             |
| -------------- | ---------------------------- | --------------- | -------------------------------------------------------------------------------------------------------- |
| `open`         | `boolean`                    | required        | Shows the dialog.                                                                                        |
| `onOpenChange` | `(open: boolean) => void`    | required        | Called with `false` when the user closes the dialog. Not called while loading.                           |
| `title`        | `ReactNode`                  | required        | The question. It is the name of the dialog.                                                              |
| `description`  | `ReactNode`                  | required        | What the action does. It is in a `<div>`, so it can hold paragraphs and lists.                           |
| `confirmLabel` | `ReactNode`                  | required        | The text of the button that starts the action. Name the action, for example "Delete".                    |
| `cancelLabel`  | `ReactNode`                  | `'Cancel'`      | The text of the button that closes the dialog. Give it in an app that is not in English.                 |
| `variant`      | `'destructive' \| 'default'` | `'destructive'` | The look of the button that starts the action.                                                           |
| `loading`      | `boolean`                    | `false`         | The action runs. The dialog cannot be closed by the user.                                                |
| `error`        | `ReactNode`                  |                 | Why the action failed. It shows in the dialog in an `Alert` of the kit, so a screen reader announces it. |
| `onConfirm`    | `() => void`                 | required        | Starts the action. The app closes the dialog when the action succeeds.                                   |

```tsx
import { useState } from 'react';

import { Button } from '@zukhruf/shadcn';
import { ConfirmDialog } from '@zukhruf/ui';

export function DeleteVendorButton({
  deleteVendor,
}: {
  deleteVendor(): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const onConfirm = async () => {
    setLoading(true);
    setError(undefined);
    try {
      await deleteVendor();
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <Button variant="destructive" onClick={() => setOpen(true)}>
        Delete
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete vendor?"
        description="Linked invoices are kept."
        confirmLabel="Delete"
        loading={loading}
        error={error}
        onConfirm={() => void onConfirm()}
      />
    </>
  );
}
```

The dialog opens with the keyboard focus on Cancel, so Enter does not start the action by accident. This is also so when the description holds a link. When the action fails, the focus stays on the button that started it, so the user can try again.

## Editable

`Editable` edits a saved text value in place, for example the title of a chat or a report. It has two parts: `Editable.Preview`, a button that shows the value, and `Editable.Input`, a bare input that edits a draft. The root renders no element of its own. Each part shows and hides itself: the Preview while not editing, the Input while editing. It needs no `ClockProvider`: it waits only on `requestAnimationFrame` and a microtask, which are not timers of `UiClock`.

```ts
export type EditableAccessibleName =
  { 'aria-label': string } | { 'aria-labelledby': string };

/** Owner mode: the owner opens and closes the edit (a React Router fetcher, a state machine). */
export interface OwnerSave {
  editing: boolean;
  /** true when the Preview is clicked; false on cancel. Never false on commit: the owner closes. */
  onEditingChange: (editing: boolean) => void;
  /** A save is in flight: the input keeps focus, read-only and aria-busy, and a commit or Escape is ignored. */
  saving: boolean;
  /** Called with a trimmed, changed, non-empty value. The owner closes by editing={false}. */
  onValueCommit: (next: string) => void;
  defaultEditing?: never;
}

/** Promise mode: the package awaits the save, derives saving from it, and closes when it resolves. */
export type PromiseSave = {
  saving?: never;
  onValueCommit: (next: string) => PromiseLike<unknown>;
} & (
  | {
      editing: boolean;
      onEditingChange: (editing: boolean) => void;
      defaultEditing?: never;
    }
  | {
      editing?: never;
      defaultEditing?: boolean;
      onEditingChange?: (editing: boolean) => void;
    }
);

export type EditableProps = (OwnerSave | PromiseSave) & {
  /** The saved value. Each edit starts from it. */
  value: string;
  /** Gets focus when a key ends the edit; a blur leaves focus where the user put it. Default: the Preview. */
  finalFocus?: RefObject<HTMLElement | null>;
  disabled?: boolean;
  placeholder?: string;
  maxLength?: number;
  children: ReactNode;
};

export function Editable(props: EditableProps): ReactNode;
export namespace Editable {
  function Preview(
    props: EditableAccessibleName & {
      className?: string;
      children?: ReactNode;
    },
  ): ReactNode;
  function Input(
    props: EditableAccessibleName & {
      className?: string;
      'aria-invalid'?: boolean;
      'aria-describedby'?: string;
    },
  ): ReactNode;
}
```

### Two ways to save

The `saving` prop picks the mode. The types refuse each mix: owner mode with `defaultEditing`, promise mode with both `editing` and `defaultEditing`, a controlled promise mode with no `onEditingChange`, and a promise-mode save that returns nothing (write `async`).

| Mode    | Who knows the save                                       | Who closes the edit                                                       | A failed save                                                                         |
| ------- | -------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Owner   | The owner: it gives `saving`, for example from a fetcher | The owner, with `editing={false}`                                         | The owner keeps `editing` true and shows the error                                    |
| Promise | The package: `onValueCommit` returns a promise it awaits | The package, when the promise resolves; it calls `onEditingChange(false)` | The promise rejects; the edit stays open with the draft, and the error is the owner's |

Owner mode, a sidebar row whose save is a React Router fetcher. The owner has its own trigger (a double-click on the row), so it places the parts itself:

```tsx
<Editable
  value={title}
  editing={editing}
  onEditingChange={setRenaming}
  saving={fetcher.state !== 'idle'}
  onValueCommit={(next) =>
    void fetcher.submit({ intent: 'rename', title: next }, { method: 'post' })
  }
  finalFocus={rowRef}
>
  {editing ? (
    <Editable.Input
      aria-label={t('questionTitle')}
      aria-invalid={refused || undefined}
      aria-describedby={refused ? refusalId : undefined}
    />
  ) : (
    <NavLink ref={rowRef} to={to} onDoubleClick={() => setRenaming(true)}>
      {title}
    </NavLink>
  )}
</Editable>
```

Promise mode, uncontrolled. A click on the Preview opens the edit, and the Preview gets focus back when it ends:

```tsx
<Editable
  value={title}
  onValueCommit={(next) => rename.mutateAsync({ id, title: next })}
  placeholder={t('reportTitle')}
  maxLength={140}
>
  <Editable.Preview
    aria-label={t('renameReport')}
    className="truncate font-semibold"
  />
  <Editable.Input aria-label={t('reportTitle')} className="font-semibold" />
</Editable>
```

### What each event does

| Event                                  | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Click on the Preview                   | `onEditingChange(true)`; an uncontrolled root opens itself. Nothing when `disabled`.                                                                                                                                                                                                                                                                                                                                                                                                  |
| The Input appears                      | It takes focus with its whole text selected, and again one frame later, so a closing menu can not move focus away.                                                                                                                                                                                                                                                                                                                                                                    |
| Enter                                  | Commit. `preventDefault`.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Blur                                   | Commit, but only once the Input has held focus for one frame.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Escape                                 | Cancel, but not while saving. `preventDefault` and `stopPropagation`, so a sheet or a dialog around the Input stays open.                                                                                                                                                                                                                                                                                                                                                             |
| A key while an input method composes   | Nothing. A key whose event is already `defaultPrevented` does nothing too.                                                                                                                                                                                                                                                                                                                                                                                                            |
| Commit                                 | The draft is trimmed. Empty or equal to `value`: cancel. Else `onValueCommit(trimmed)`. Ignored while saving.                                                                                                                                                                                                                                                                                                                                                                         |
| Cancel                                 | `onEditingChange(false)`; an uncontrolled root closes itself.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Saving                                 | The Input stays enabled and keeps focus: it is `readOnly` and `aria-busy`. A disabled input would lose focus to the body.                                                                                                                                                                                                                                                                                                                                                             |
| Saving ends and the edit is still open | The Input takes focus with its text selected again, so the user can fix the value.                                                                                                                                                                                                                                                                                                                                                                                                    |
| The edit ends                          | When a key ended the edit (Escape, Enter that commits or cancels, or the owner closing after a save that Enter started), `finalFocus` (default: the Preview) gets focus in a microtask after the commit that removes the Input: before any frame, and on the element that commit rendered, also when the owner remounted it. A dialog's focus manager then finds focus on `finalFocus`, not on the body, and leaves it. An edit that a blur ended leaves focus where the user put it. |

Each part throws `<Editable.Preview> must be rendered inside <Editable>` (or `<Editable.Input>`) outside a root.

### Words and direction

`Editable` has no English string. Each part needs `aria-label` or `aria-labelledby`, and the type refuses a part with neither. The Input and the Preview have `dir="auto"`, so a title in Arabic or in English reads in its own direction. The owner gives the error text and links it with `aria-invalid` and `aria-describedby`.

The Input is a bare `<input>`, not the `Input` of `@zukhruf/shadcn`. Its fixed height, border, full width and `md:text-sm` fight inline text. The bare input takes the text style around it and hugs its content (`field-sizing-content`).

### The same concepts in other systems

| Concept             | Other systems                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Editable            | Ark UI and Chakra UI v3 `Editable`, Dice UI `Editable`, Atlassian `InlineEdit`, React Spectrum S2 `EditableCell` |
| Editing, controlled | Ark `edit` / `defaultEdit` / `onEditChange`, Dice `editing` / `defaultEditing` / `onEditingChange`               |
| Commit              | Ark `onValueCommit`, Atlassian `onConfirm`, Dice `onSubmit`                                                      |
| Saving              | React Spectrum S2 `isSaving`                                                                                     |
| Final focus         | Base UI Dialog `finalFocus`, Ark `finalFocusEl`                                                                  |

`@ark-ui/react` is the only maintained package with an editable part. It is not used: it brings a second component system (zag state machines) beside Base UI under `@zukhruf/shadcn`. Dice UI's `Editable` is a registry file to copy, not a package. Atlassian's needs `@atlaskit/*` and Compiled CSS.

## StatusIndicator

`StatusIndicator` is a small mark that says what state one thing is in, for example a deployment or an import. The required `status` picks the shape and the color together, so a red check cannot be written. It is a `<span>` with no interaction. It works in a sentence, a table cell, a sidebar row and a `Badge` with `variant="outline"`. It needs no `ClockProvider`.

| `status`      | Use it when                                                         | Mark                                       | Color                |
| ------------- | ------------------------------------------------------------------- | ------------------------------------------ | -------------------- |
| `success`     | It worked, or it is up to date.                                     | A check                                    | `--success`          |
| `warning`     | It works, but it needs attention.                                   | A filled triangle with an exclamation mark | `--warning`          |
| `error`       | It failed.                                                          | A filled circle with a cross               | `--destructive`      |
| `in-progress` | It runs now.                                                        | An open arc that turns                     | `--primary`          |
| `neutral`     | The state is known, and it is neither good nor bad: idle or paused. | A small solid dot                          | `--muted-foreground` |
| `off`         | The user switched it off.                                           | A hollow ring                              | `--muted-foreground` |
| `unknown`     | Nobody has a reading.                                               | A short dash                               | `--muted-foreground` |

It has two forms, and the types refuse each mix of them. One of the two is required:

- **With text.** Give `children`. The text is shown and read, and the mark is hidden from a screen reader. Set `role="status"` when this one text changes while the user watches; do not set it on each row of a list.
- **Mark only.** Give `aria-label`. The mark is an image with that name.

```tsx
import { Badge } from '@zukhruf/shadcn';
import { StatusIndicator } from '@zukhruf/ui';

<StatusIndicator status="success">Connected</StatusIndicator>;

<StatusIndicator status="off" aria-label="Off" />;

// The pill is a Badge around the indicator:
<Badge variant="outline">
  <StatusIndicator status="error">Failed</StatusIndicator>
</Badge>;
```

- **Only the mark has the color.** The text keeps the color around it. The mark keeps its color also in a focused `DropdownMenuItem` or `SelectItem`, which sets the text color of each element in it.
- **Do not put it on an inverse surface.** That is a default `Badge`, a default `Button` or a tooltip: dark in the light theme and light in the dark theme. The colors of the marks are for the normal surfaces of the theme. On a default `Badge` the arc of `in-progress` has the color of the surface (1.00:1), so nobody sees it, and in the dark theme each mark is under 3:1. Thus a `Badge` needs `variant="outline"`, which has no fill and shows the surface around it.
- **The mark stays with the first word.** A line does not break between them, and the rest of the text wraps as usual.
- **The mark is `1em`.** It follows the text size, also in a kit component that sizes its icons, such as `SidebarMenuButton`, `Button` or `AttachmentMedia`. Set the text size with `className`. A mark with no text does not shrink, so it stays whole beside a long name in a `SidebarMenuButton`.
- **In forced colors each mark has the color of the text.** That is, for example, the high contrast of Windows. The shape says the status there.
- **`in-progress` turns with CSS.** It stands still when the user asks for reduced motion.
- **`StatusIndicator` has no English string.** The app keeps one map from its own states to a status and a text, see [the recipe](./docs/recipes/show-the-state-of-a-deployment.md).

```ts
export type Status =
  | 'success'
  | 'warning'
  | 'error'
  | 'in-progress'
  | 'neutral'
  | 'off'
  | 'unknown';

export type StatusIndicatorSpanProps = Omit<
  ComponentProps<'span'>,
  'children' | 'role' | 'aria-label' | 'aria-labelledby' | 'aria-hidden'
>;

export interface StatusIndicatorWithText extends StatusIndicatorSpanProps {
  status: Status;
  children: Exclude<ReactNode, boolean | null | undefined>;
  role?: 'status';
  'aria-label'?: never;
}

export interface StatusIndicatorMarkOnly extends StatusIndicatorSpanProps {
  status: Status;
  'aria-label': string;
  children?: never;
  role?: never;
}

export type StatusIndicatorProps =
  StatusIndicatorWithText | StatusIndicatorMarkOnly;

export function StatusIndicator(props: StatusIndicatorProps): ReactElement;
```

### The success and warning colors

`@zukhruf/shadcn` does not set `--success` and `--warning`. The stylesheet of this package sets them for the light and the dark theme, in `@layer base`, and maps them to `--color-success` and `--color-warning`. Thus classes such as `text-success` also work in the app. To change a color, set the variable after the import, for each theme:

```css
:root {
  --success: oklch(0.5 0.13 160);
}

.dark {
  --success: oklch(0.8 0.17 160);
}
```

Keep each color at 3:1 or more to the surfaces that hold the mark, the WCAG AA limit for graphics. The defaults on the surfaces of the kit's theme:

| Token       | Theme | Value                        | `--background` | `--sidebar` | `--muted`, `--accent` |
| ----------- | ----- | ---------------------------- | -------------- | ----------- | --------------------- |
| `--success` | light | `oklch(0.527 0.154 150.069)` | 4.94:1         | 4.73:1      | 4.53:1                |
| `--success` | dark  | `oklch(0.792 0.209 151.711)` | 11.15:1        | 10.09:1     | 8.51:1                |
| `--warning` | light | `oklch(0.555 0.163 48.998)`  | 5.05:1         | 4.84:1      | 4.63:1                |
| `--warning` | dark  | `oklch(0.828 0.189 84.429)`  | 11.53:1        | 10.43:1     | 8.80:1                |

## The clock

See [ADR 0001](./docs/adr/0001-a-component-gets-the-clock-from-a-required-provider.md).

`TheButton` waits on a timer for the delay. A component that waits on a timer or reads the time gets its clock from `useClock`. The app gives the clock one time, at its root, with `ClockProvider`. `useClock` throws when no provider is above it. There is no default clock.

```ts
export interface UiClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(timer: unknown): void;
  Date: { now(): number };
  performance: { now(): number };
}

export function ClockProvider(props: {
  clock: UiClock;
  children: ReactNode;
}): ReactNode;

/** @throws Error when no ClockProvider is above the component. */
export function useClock(): UiClock;
```

`globalThis` and `createClock()` of `@sinonjs/fake-timers` both have each member. You can give a `UiClock` to a function of `@zukhruf/async`, for example `delay`, because `UiClock` has each member of its `Clock`.

### An app

The root of the app gives `globalThis`:

```tsx
import { createRoot } from 'react-dom/client';

import { ClockProvider } from '@zukhruf/ui';

createRoot(container).render(
  <ClockProvider clock={globalThis}>
    <App />
  </ClockProvider>,
);
```

### A component

`useDelayedLoading` of `TheButton` gets its clock from `useClock`. `TheButton` calls the hook on each render, so a button with no provider throws at its first render, also when it never loads.

```ts
function useDelayedLoading(loading: boolean, delay: number) {
  const clock = useClock();
  const [delayPassed, setDelayPassed] = useState(false);

  useEffect(() => {
    if (!loading) {
      return;
    }

    const timerId = clock.setTimeout(() => {
      setDelayPassed(true);
    }, delay);

    return () => {
      clock.clearTimeout(timerId);
      queueMicrotask(() => setDelayPassed(false));
    };
  }, [clock, loading, delay]);

  return loading && delayPassed;
}
```

A decision about "now" stays a function that takes the time as an argument. The component that calls it reads the time from `useClock`:

```ts
const now = new Date(useClock().Date.now());
```

### A test

A test gives `createClock()`. The clock does not replace a global, and the test moves the time inside `act`. This test, `src/the-button/spinner-shows-after-the-delay.test.ts` with its shared setup written out, takes no real time for the delay. The test gives `children` in the props, because the type of `ClockProvider` requires it.

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

// React reads whether it runs in a test from this global: set once, for every
// test of the module.
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

test('while loading, the spinner shows only after the delay, and each new load waits for the delay again', async () => {
  // Arrange
  GlobalRegistrator.register();
  try {
    const { createRoot } = await import('react-dom/client');
    const { ClockProvider, TheButton } = await import('@zukhruf/ui');
    const clock = createClock();
    const root = createRoot(
      document.body.appendChild(document.createElement('div')),
    );
    const spinnerShows = () =>
      document
        .querySelector('svg.animate-spin')
        ?.parentElement?.classList.contains('opacity-100') === true;
    const render = (loading: boolean) =>
      act(async () => {
        root.render(
          createElement(ClockProvider, {
            clock,
            children: createElement(
              TheButton,
              { loading, delay: 1000 },
              'Save',
            ),
          }),
        );
      });
    try {
      // Act
      await render(true);
      const atStart = spinnerShows();
      await act(() => clock.tickAsync(999));
      const beforeDelay = spinnerShows();
      await act(() => clock.tickAsync(1));
      const afterDelay = spinnerShows();
      await render(false);
      const afterLoad = spinnerShows();
      await render(true);
      const atNextStart = spinnerShows();
      await render(false);
      await act(() => clock.tickAsync(300));

      // Assert
      assert.deepEqual(
        { atStart, beforeDelay, afterDelay, afterLoad, atNextStart },
        {
          atStart: false,
          beforeDelay: false,
          afterDelay: true,
          afterLoad: false,
          atNextStart: false,
        },
      );
      assert.equal(clock.countTimers(), 0);
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    await GlobalRegistrator.unregister();
  }
});
```

- The test moves the time to 1 ms before the delay. A test on real time can not do this.
- `clock.countTimers()` shows that the end of a load stops the delay timer, and that the 300 ms slide-out of a spinner that showed leaves no timer once the test moves the time past it. A test on real time can only sleep and hope.
- The other three tests of the file render `TheButton` too. Each one puts it in a `ClockProvider` with `createClock()`, and does not move the time.
- The test of the missing provider gives a function to `assert.rejects`: `assert.rejects(async () => { await act(…); }, /ClockProvider/)`. `act` returns a thenable and not a `Promise`, so `assert.rejects(act(…))` fails with `ERR_INVALID_ARG_TYPE`.

## Documentation

**Recipes**

- [Show the state of a deployment](./docs/recipes/show-the-state-of-a-deployment.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-a-component-gets-the-clock-from-a-required-provider.md): a component gets the clock from a required provider.
- [ADR 0002](./docs/adr/0002-one-status-picks-the-shape-and-the-color.md): one status picks the shape and the color.
- [ADR 0003](./docs/adr/0003-a-component-enters-the-package-only-when-it-owns-a-behaviour.md): a component enters the package only when it owns a behaviour.

**Copied code**

- [docs/copied-code.md](./docs/copied-code.md): the code that is in two places, and where.
