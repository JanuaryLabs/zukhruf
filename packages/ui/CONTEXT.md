# UI

React components that an app builds from the components of `@zukhruf/shadcn`. This package is in the UI extension layer of the workspace ADR. It ships the components and one stylesheet. The app gives `@zukhruf/shadcn` and its theme.

## Language

**UI extension**:
A package of React components that an app builds from the components of `@zukhruf/shadcn`. It lists `@zukhruf/shadcn` as a peer dependency, so the app has one copy and one theme. The term comes from Mantine, which calls the packages on top of `@mantine/core` extensions.
_Avoid_: Plugin, add-on, wrapper, UI package (a UI package of the workspace ADR imports no zukhruf package)

**Component**:
One React component that this package exports, for example `TheButton`.
_Avoid_: Widget, element (an element is a DOM element), primitive

**Kit component**:
A component of `@zukhruf/shadcn` that a component of this package uses, for example `Button` or `Tooltip`.
_Avoid_: Base component (zukhruf uses base for its lowest layer), primitive

**Loading**:
The state of `TheButton` while the `loading` prop is true. The button is disabled in this state, but it keeps the keyboard focus, unless the app also gives `disabled`. `Confirm` and `ConfirmDialog` have the same prop: there it means that the action runs, so the user cannot close the dialog, and the root gives it to its button.
_Avoid_: Busy, pending (a pending promise is a different thing)

**Delay**:
The time in milliseconds from the start of loading to the spinner. A load that ends before the delay shows no spinner.
_Avoid_: Debounce (a debounce waits for the input to stop), timeout

**Clock**:
The object that gives the timers and the time to the components of one React tree. The type is `UiClock`. An app gives `globalThis`, and a test gives `createClock()` of `@sinonjs/fake-timers`. There is no default.
_Avoid_: Timer (a timer is one wait on the clock), time provider, scheduler

**Clock provider**:
`ClockProvider`, the component that gives the clock to the tree below it. `useClock` throws when no clock provider is above the component.
_Avoid_: Clock context (the context is private to this package), wrapper

**Spinner**:
The indicator that shows while the delay has passed and the button is still loading. It takes the place of the icon. By default it is the `Spinner` of `@zukhruf/shadcn`, which turns, or fades in and out in place under `prefers-reduced-motion: reduce`; the `spinner` prop replaces it. It is hidden from assistive technology, so the name of a loading button stays its label. It is in the page only while it shows and during its 300 ms slide-out, so an idle button runs no animation: an infinite animation that opacity hides still runs, and Chromium drew it at about 12% of a CPU core (#9625).
_Avoid_: Loader (Lucide names its icons loaders), progress (a progress bar shows an amount)

**Icon**:
The `icon` prop: a React element, or a Lucide component that `TheButton` draws at size 4.
_Avoid_: Image, glyph

**Icon button**:
A `TheButton` with a size that starts with `icon`. It shows only the icon or the spinner, and no text.
_Avoid_: Icon-only button, square button

**Tooltip**:
The `tooltip` prop: a text that a kit `Tooltip` shows when the user hovers over or focuses the button.
_Avoid_: Title (the `title` attribute is a different thing), hint, label (an `aria-label` is a different thing)

**Stylesheet**:
`styles.css`, the one CSS file that an app imports after `@zukhruf/shadcn/styles.css`. It registers the `dist` folder with `@source`, so Tailwind CSS makes the classes of the components. It also sizes the mark of a status indicator and holds it to the first word, and it sets the defaults of `--success` and `--warning`, which `@zukhruf/shadcn` does not set.
_Avoid_: Theme (the theme comes from `@zukhruf/shadcn` and the app), CSS bundle

**Confirm**:
`Confirm`, the component that asks the user before an action. Its parts are `Confirm.Cancel` and `Confirm.Action`. It is the kit's `AlertDialog` with a loading state: while the action runs, the user cannot close the dialog, and only the app can. The app gives the title, the description and the layout from the kit.
_Avoid_: Confirmation, prompt (the browser's `prompt` asks for a text), modal

**Confirm dialog**:
`ConfirmDialog`, a `Confirm` that is ready to use, with a title, a description, two buttons and an error. It is for the plain case.
_Avoid_: Alert dialog (the kit component below it), delete dialog (a delete is one of its uses)

**Editable**:
`Editable`, the component that edits a saved text value in place. Its parts are the preview and the input. The root renders no element of its own. The name is the majority of the leaders: Ark UI, Chakra UI and Dice UI.
_Avoid_: Inline edit (Atlassian only), rename field, editable text

**Preview**:
`Editable.Preview`, the button that shows the saved value while not editing. A click on it opens the edit.
_Avoid_: Display, read view, trigger (an owner can have its own trigger)

**Draft**:
The text in the input while editing. Each edit starts it from the saved value. It is private to the component.
_Avoid_: Value (the value is the saved one), buffer

**Commit**:
Enter, or a blur after the first frame. The draft is trimmed; an empty or unchanged draft cancels, any other calls `onValueCommit`.
_Avoid_: Submit (no form is submitted), confirm, save (the save is the owner's call)

**Owner mode**:
The mode of `Editable` with a `saving` prop. The owner gives `editing` and `saving`, for example from a React Router fetcher, and closes the edit itself.
_Avoid_: Controlled mode (a promise mode can be controlled too), manual mode

**Promise mode**:
The mode of `Editable` with no `saving` prop. `onValueCommit` returns a promise; the component is saving until it settles, closes when it resolves and stays open when it rejects.
_Avoid_: Async mode, auto mode

**Saving**:
The state of `Editable` while a save is in flight: the owner's `saving` prop, or a promise of promise mode that has not settled. The input keeps focus, read-only and `aria-busy` (a disabled input would lose focus to the body), and a commit or an Escape is ignored.
_Avoid_: Pending (a pending promise is a different thing), loading (the loading of `TheButton`), busy

**Final focus**:
The element that gets focus when a key ends an edit (Escape, or Enter that commits or cancels): the `finalFocus` ref, or by default the preview. It gets focus in a microtask after the commit that removes the input, before any frame, so a dialog's focus manager never finds focus on the body. An edit that a blur ended does not move focus, so a user who moved focus keeps it. How the edit ended decides, not where focus is. The name is Base UI's, and Base UI returns a dialog's final focus in a microtask too.
_Avoid_: Restore focus, return focus target

**Status indicator**:
`StatusIndicator`, a small mark that says what state one thing is in, with its text or its accessible name. "Status indicator" is the name of the pattern in Carbon.
_Avoid_: Status dot (a dot is one of the marks), status light, badge (a kit `Badge` is a pill that can hold a status indicator)

**Status**:
The `status` prop: `success`, `warning`, `error`, `in-progress`, `neutral`, `off` or `unknown`. It picks the shape and the color together. The app maps its own states to it.
_Avoid_: Variant, tone (a tone is a color only), state (the state is the app's own)

**Mark**:
The drawing of a status indicator. Each status has its own shape, so the color is never the only signal. The mark is as large as the text, `1em`.
_Avoid_: Icon (the icon is a prop of `TheButton`), dot, glyph

**Neutral**, **off** and **unknown**:
The three quiet statuses. Neutral is known, and neither good nor bad: idle, waiting, paused. Off is switched off by the user. Unknown means that nobody has a reading.
_Avoid_: Idle (one case of neutral), disabled, none

**Mark only**:
The form of a status indicator with an `aria-label` and no text. The mark is then an image with that name.
_Avoid_: Compact (Carbon's flag), icon-only
