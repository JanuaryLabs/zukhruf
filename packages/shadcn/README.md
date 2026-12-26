# @zukhruf/shadcn

Each [shadcn/ui](https://ui.shadcn.com) component, as one package. The components use Base UI as their headless library and nova as their preset. An app imports the components from one entry and the styles from one stylesheet. The app sets its theme with CSS variables.

shadcn/ui is not a package. Its CLI copies the source of each component into the repo of the app. Thus each app keeps its own copy, and the copies drift apart. A fix in one copy does not go into the other copies. For example, two apps each wrote the same fix for a tall dialog, and other apps still do not have it. Also, `shadcn add --overwrite` writes over a copy, and it removes the changes that an app made by hand. This package keeps one copy. A fix goes into the package one time, and each app gets it with the next version.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm i @zukhruf/shadcn
```

The peer dependencies are `react` 19, `react-dom` 19 and `tailwindcss` 4.3 or later. The other dependencies, for example `@base-ui/react` and `lucide-react`, install with the package.

Import the stylesheet in the Tailwind CSS file of the app, after Tailwind:

```css
@import 'tailwindcss';
@import '@zukhruf/shadcn/styles.css';
```

Import the components from the entry:

```tsx
import { Button, Dialog, DialogContent } from '@zukhruf/shadcn';
```

Obey two rules:

- **Use a plain `@import`.** Do not write `@import '@zukhruf/shadcn/styles.css' layer(components);`. A `layer()` puts all of the stylesheet into a layer, also its `@utility` and `@source` rules. Tailwind CSS refuses these rules in a layer. The build stops with the error "`@utility` cannot be nested."
- **Do not add an `@source` for the package.** The stylesheet registers its own `dist` folder. Tailwind CSS then finds the classes of the components. See [ADR 0003](./docs/adr/0003-the-stylesheet-registers-its-own-source-and-keeps-its-patches-in-layers.md).

## Set the theme

The theme is the values of a set of CSS variables, for example `--primary`, `--background` and `--radius`. To change the theme, set the variables after the import:

```css
@import 'tailwindcss';
@import '@zukhruf/shadcn/styles.css';

:root {
  --primary: oklch(0.55 0.2 260);
  --radius: 0.5rem;
  --control-height: 2.5rem;
  --control-background: var(--card);
}

.dark {
  --primary: oklch(0.7 0.15 260);
}
```

- The package sets the default theme in `@layer base`. A rule outside of a layer wins over it. A rule in `@layer base` that comes after the import also wins over it. Thus a host theme in a layer, for example the ChatGPT tokens of OpenAI, can set the variables. A rule in `@layer theme` loses, because Tailwind CSS declares `theme` before `base`. See [ADR 0005](./docs/adr/0005-the-default-theme-is-in-layer-base.md).
- The `.dark` class switches to the dark theme. Put it on an element, usually `<html>`. The element and all elements in it then use the `.dark` variables.

The `@theme inline` block of `theme.css` maps these variables to Tailwind CSS colors, so that a class such as `bg-primary` reads them:

- `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--destructive`, `--border`, `--input` and `--ring`.
- `--chart-1` to `--chart-5`.
- `--sidebar`, `--sidebar-foreground`, `--sidebar-primary`, `--sidebar-primary-foreground`, `--sidebar-accent`, `--sidebar-accent-foreground`, `--sidebar-border` and `--sidebar-ring`.

`--radius` gives the radii `--radius-sm` to `--radius-4xl`. `theme.css` does not set or map `--destructive-foreground`, `--success`, `--warning` or `--font-heading`. Thus a class such as `text-destructive-foreground` or `bg-success` has no color. An app that needs such a variable sets it, and maps it in its own `@theme inline` block ([Tailwind CSS: theme variables](https://tailwindcss.com/docs/theme)):

```css
:root {
  --success: oklch(0.6 0.15 150);
}

@theme inline {
  --color-success: var(--success);
}
```

For `--success` and `--warning`, an app can import `@zukhruf/ui/styles.css` after this stylesheet instead. It sets both for the light and the dark theme and maps them, so classes such as `bg-success` and `text-warning` have a color. See [the success and warning colors](../ui/README.md#the-success-and-warning-colors) of `@zukhruf/ui`.

The preset is fixed. The class strings of each component contain the preset, for example the rounded corners and the spacing of the dialog. Thus an app cannot change the preset. An app changes only the theme. See [ADR 0004](./docs/adr/0004-the-components-use-base-ui-and-the-nova-preset.md).

The theme also covers the density of the controls and the field labels: `--control-height`, `--control-height-sm`, `--control-background`, `--field-label-foreground` and `--field-label-font-size` (see [what the stylesheet adds](#what-the-stylesheet-adds-to-stock-shadcnui)). Set a token, not a `className` restyle such as `h-10 bg-card` on each control. A subtree can set a second value, for example taller controls on the auth pages. See [ADR 0006](./docs/adr/0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md).

## Read the open state of the sidebar on the server

`SidebarProvider` keeps its open state in a cookie. `SIDEBAR_COOKIE_NAME` is the name of that cookie. Use it to read the open state of the sidebar on the server, and give the value to `defaultOpen`:

```tsx
import { SIDEBAR_COOKIE_NAME, SidebarProvider } from '@zukhruf/shadcn';

const defaultOpen = cookies.get(SIDEBAR_COOKIE_NAME)?.value !== 'false';

<SidebarProvider defaultOpen={defaultOpen}>{children}</SidebarProvider>;
```

## Set the element that a component renders

Base UI uses the `render` prop where Radix UI uses `asChild`. The `render` prop sets the element that the component renders.

Radix UI:

```tsx
<DialogTrigger asChild>
  <Button variant="outline">Open</Button>
</DialogTrigger>
```

Base UI:

```tsx
<DialogTrigger render={<Button variant="outline" />}>Open</DialogTrigger>
```

## Show the components right to left

The sync installs the components in the RTL mode of shadcn (`"rtl": true` in `components.json`). The CLI then writes logical classes in place of physical ones: `ps-2.5` for `pl-2.5`, `end-2` for `right-2`, `text-start` for `text-left`, `rtl:rotate-180` on a chevron that points forward, `rtl:` translations for the switch thumb and the submenu line of the sidebar, and `side="inline-end"` for a submenu. Thus each component mirrors itself in a right-to-left page, and it renders as before in a left-to-right page. The side of a `Sheet`, a `Drawer` and a `Sidebar` does not mirror: `side` and `swipeDirection` name a physical edge of the window in both directions. An app that wants the edge where the text ends picks the side by the direction, as the RTL example of shadcn/ui does: `side={dir === 'rtl' ? 'left' : 'right'}`, and `swipeDirection` the same way ([shadcn/ui: Sheet](https://ui.shadcn.com/docs/components/base/sheet#rtl)).

A right-to-left app sets `dir="rtl"` on `<html>` and wraps its tree in `<DirectionProvider direction="rtl">`. Base UI positions popups and moves the keyboard focus by the direction of `DirectionProvider`. The popups render in a portal at the end of `<body>`, so they get the direction from `<html>`, not from an element inside the app.

Not fixed: the mobile sidebar has a hidden title and description in English (`Sidebar`, `Displays the mobile sidebar.`), and `SidebarTrigger` has the hidden label `Toggle Sidebar`. The latest registry item of shadcn/ui has these strings. Give `SidebarTrigger` an `aria-label` to change its accessible name.

## What the stylesheet adds to stock shadcn/ui

The stylesheet has sixteen patches:

- **A pointer cursor on enabled buttons.** In Tailwind CSS 4, a button has the default cursor of the browser, not the pointer. The upgrade guide of Tailwind CSS gives a rule that sets the pointer again. The patch is that rule, in `@layer base`.
- **A disabled button that stays focusable looks disabled.** With `focusableWhenDisabled`, Base UI writes `data-disabled` and `aria-disabled` on the button, and not the `disabled` attribute. The classes `disabled:opacity-50` and `disabled:pointer-events-none` of `Button` then do not apply, so the button looked enabled. The patch gives `.group/button[data-disabled]` the same two values, in `@layer components`.
- **A cap on the height of a dialog.** A dialog is never taller than the window minus `2rem`, and it scrolls when its content is taller. Thus the buttons at the bottom of a tall dialog stay on the screen. The rule is `max-height: calc(100dvh - 2rem); overflow-y: auto` on `[data-slot="dialog-content"]`. The patch is in `@layer components`.
- **The width of the mobile sidebar.** On a small screen, the sidebar is in a `Sheet`. The class `data-[side=left]:w-3/4` of the `Sheet` wins over the class `w-(--sidebar-width)` of the sidebar. Thus the sidebar was 3/4 of the window: 292.5px, not 288px, in a window of 390px. The patch sets `width: var(--sidebar-width)` on `[data-slot="sidebar"][data-mobile="true"][data-side]`.
- **A keyboard shortcut reads left to right.** In Arabic, the direction of the page shows the shortcut `⌘P` of a menu item as `P⌘`. The rule `unicode-bidi: plaintext` on `[data-slot="dropdown-menu-shortcut"]` takes the direction of the shortcut from its own text. The element stays right to left, so its `ms-auto` still puts it at the far end of the item. `direction: ltr` would turn `ms-auto` into a left margin, and the shortcut would move next to the label. The patch is in `@layer components`.
- **A left or right drawer scales from its edge.** `Drawer` uses the classes `origin-start` and `origin-end`, which Tailwind CSS does not have. Thus a left or right drawer with a nested drawer scaled from its center. The patch adds the two classes as `@utility` rules: `origin-start` is the left edge and `origin-end` is the right edge, and the two change sides on a right-to-left page. In a `Drawer` they do not change sides, because of the drawer patch below.
- **A tabs list that wraps grows to its rows.** The class `group-data-horizontal/tabs:h-8` of `TabsList` wins over the class `h-auto` of the app: both have the specificity of one class, and Tailwind CSS puts a class with a variant after a plain class. Thus a horizontal list with `flex-wrap` stayed 32px tall and its second row covered the content below it. In Meddit, at a width of 390px, four tabs took two rows of 74px in a list of 32px. The patch sets `height: auto` on `[data-slot="tabs-list"][data-orientation="horizontal"].flex-wrap`. A list with `flex-wrap` on one row also takes the height of its triggers: in Meddit at 1440px, 34px in place of 32px. The patch leaves a list without `flex-wrap` at 32px. Its triggers are `h-[calc(100%-1px)]`, thus 25px, and in a list of auto height the percentage does not resolve, so they would grow to 26px.

- **A select popup sits on its trigger.** With `alignItemWithTrigger`, the default of `SelectContent`, Base UI lines up the text of the selected item with the text of the trigger. The trigger's text starts after a 1px border and `ps-2.5`, 11px; the popup draws its edge with `ring-1`, a shadow, so the item's text started at 10px. Thus the popup sat 1px off the trigger: in Meddit at 1280px, 769–1169 for a trigger at 768–1168, and the label under the popup showed at its edge. The patch sets `padding-inline: 1px` on `[data-slot="select-content"]`, in `@layer components`. The popup then has the trigger's edges in both directions, and a popup opened without `alignItemWithTrigger` lines up its text with the trigger's text too.

- **The controls take their height and background from the theme.** `--control-height` sets the height of `Input`, `SelectTrigger` at `data-size="default"`, `InputGroup` and `Button` at the default size, and the minimum height of `Textarea` and `ComboboxChips`. `--control-height-sm` sets the height of `Button` at `size="sm"`. The button rules are keyed on the `group/button` class of `buttonVariants()`, so a link with the classes of a button takes them too. `--control-background` sets the background of `Input`, `Textarea`, `SelectTrigger`, `InputGroup`, `ComboboxChips` and a `PopoverTrigger` rendered as an outline `Button`, the trigger of a date picker. A `Button` of another variant, and an outline `Button` that opens no popover, keep their nova background. Without a value, each rule falls back to nova: 32px (64px for `Textarea`), 28px, and `transparent` (`background` for the `PopoverTrigger`, `input/30` under `.dark`). Each rule is keyed on the nova class that it replaces, for example `[data-slot='input'].h-8`, so a class of the app that tailwind-merge swaps in for that class turns the rule off. A disabled control, an `InputGroup` with a textarea or a block-aligned addon, a hovered dark `SelectTrigger`, a hovered or open `PopoverTrigger` and a button of an `InputGroup` keep their nova styles. On a touch screen, which keeps a tapped control hovered and applies no `hover:` class, a tapped `SelectTrigger` or `PopoverTrigger` keeps `--control-background`. The patch is in `@layer utilities`. See [ADR 0006](./docs/adr/0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md).

- **The field labels take their colour and size from the theme.** `FieldLabel` and `FieldTitle` both write `data-slot="field-label"`. `--field-label-foreground` sets their colour and `--field-label-font-size` their size. Without a value, a label inherits its colour and keeps nova's `text-sm`, 14px. A label in a `Field` with `data-invalid="true"` keeps the `text-destructive` it inherits from the `Field`. The size rule is keyed on `text-sm`; nova gives a label no colour class, so the colour rule has no specificity and any `text-*` class of the app wins over it. The patch is in `@layer utilities`. See [ADR 0006](./docs/adr/0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md).

- **A `ToggleGroup` in a vertical `Field` is as wide as its content.** A vertical `Field` gives each child `*:w-full`, and so does a responsive `Field` until it becomes a row. That class wins over the `w-fit` of the `ToggleGroup`: both have the specificity of one class, and Tailwind CSS puts a class with a variant after a plain class. Thus the group took the full width of the `Field`. The patch gives the group its `w-fit` back. It has the specificity and the place of `*:w-full`, so each width of the app that wins over `*:w-full` wins over the patch too: `md:w-40` on the group, or `md:*:w-80` and `[&>*]:w-40` on the `Field`. To fill a vertical `Field` as before, write `w-full` on the group. A group that has only `max-w-xs` or `flex-1` needs `w-full` beside it. A plain fixed width such as `w-40` still loses to `*:w-full`, as without the patch: write `w-40!`. The other controls do not change. The patch is in `@layer utilities`.

- **The description of a destructive `Alert` has enough contrast.** nova gives it 90% of `--destructive`. On the card of the light theme, axe-core reads a contrast of 4.496:1, and WCAG 2.2 asks for 4.5:1 (success criterion 1.4.3). The patch gives the description the full `--destructive`: 4.77:1 in light and 6.2:1 in dark. An app that sets its own `--destructive` or `--card` checks the contrast of its own pair. The patch is keyed on the class `*:data-[slot=alert-description]:text-destructive/90` of the `Alert`, so a class of the app on the `Alert` with the same variant, for example `*:data-[slot=alert-description]:text-foreground`, turns it off. A class with another variant, for example `[&_[data-slot=alert-description]]:text-foreground`, does not win over this patch ([ADR 0006](./docs/adr/0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md)), so write the colour with the same variant. The patch is in `@layer utilities`.

- **A left or right `Sheet` slides from the edge it sits on, also right to left.** The RTL mode of the shadcn CLI keeps a `Sheet` with `side="right"` on the right edge, but it reverses the slide and moves the edge line. Thus on a right-to-left page the `Sheet` came in from the middle of the window, and its line was on the edge of the window. The patch gives the slide and the line of the left-to-right page back. The mobile sidebar is a `Sheet`, so it gets the patch too. A class of the app that tailwind-merge swaps in for the class of the CLI turns that part off, for example `rtl:data-[side=right]:data-ending-style:translate-x-full` or `data-[side=right]:border-s-4`. A physical class such as `data-[side=right]:border-l-4` is not swapped in, so on a right-to-left page it loses to the patch. The patch is in `@layer utilities`.

- **A left or right `Drawer` stays on the edge it closes to, also right to left.** Base UI reads `swipeDirection` as a physical direction: `"left"` closes only on a swipe to the left. The transforms of the `Drawer` are physical too. The RTL mode of the shadcn CLI writes the place, the scale origin, the corners, the edge line and the bleed as logical classes. Thus on a right-to-left page a drawer with `swipeDirection="left"` was on the right edge, and it closed to the left, across the window. The patch puts those five on the physical side again, and it keeps the swipe handle on the inner edge. As with the `Sheet`, only a class that tailwind-merge swaps in turns a part off: `data-[swipe-direction=right]:end-4`, not `data-[swipe-direction=right]:right-4`. A logical class names the side of the text, so on a right-to-left page this `end-4` puts the drawer on the left. The patch is in `@layer utilities`.

- **A loading icon pulses in place of turning for people who ask for reduced motion.** nova turns the `Spinner` and the icon of a loading toast with `animate-spin`, also under `prefers-reduced-motion: reduce`. The patch gives both the pulse of the `Skeleton` there: the opacity goes from 100% to 50% and back in 2 seconds. WCAG 2.2 does not count a change of opacity as motion animation, and an icon that stands still can look stuck. A class of the app that tailwind-merge swaps in for `animate-spin` turns the patch off: `<Spinner className="animate-[spin_1s_linear_infinite]" />` turns for everyone, and `animate-none` stands still for everyone. A `motion-reduce:animate-*` class on the `Spinner` wins over the patch too: with `motion-reduce:animate-none` it stands still for people who ask for reduced motion, and with `motion-reduce:animate-spin` it turns for them. An icon of the app outside `[data-slot="toast-icon"]` does not get the patch: write `motion-safe:animate-spin motion-reduce:animate-pulse` in place of its `animate-spin`. An app's copy of the kit's `ToastIcon` has that `data-slot`, so its loading icon gets the patch. The patch is in `@layer utilities`.

- **The chevron of a closed `Trace` row points along the text, also right to left.** The RTL mode of the shadcn CLI writes `rtl:rotate-180` on the chevrons of the other components, but not on the chevron of `TraceCollapsibleTrigger`. Thus on a right-to-left page the chevron of a closed row pointed right, back at the text. The patch turns it around, so it points left. An open row points down in both directions. A class of the app on the trigger, for example `*:data-[slot=trace-icon]:rotate-0`, still changes it. The patch is in `@layer components`.

The cursor, the disabled button, the cap, the shortcut, the select popup and the `Trace` chevron are in layers before `utilities`. Thus a utility class of the app, for example `cursor-wait` or `max-h-none`, still changes them.

The width patch is in `@layer utilities`, because only a rule in that layer wins over a utility class. Its selector has three attributes, so it wins over the two parts of `data-[side=left]:w-3/4`. The sidebar does not give its `className` to the mobile `Sheet`, so a utility class of the app cannot get to that element. To change the mobile width, write a rule outside of a layer.

The tabs patch is in `@layer utilities` for the same reason. Its selector has two attributes and a class, so it wins over the one class of `group-data-horizontal/tabs:h-8` in any order of the rules.

## Make a link look like a button

A control that goes to a different page must stay a link. Do not write `<Button render={<Link />} nativeButton={false}>`. This makes an `<a>` with `role="button"`. A screen reader then calls the link a button, and the Space key activates it.

Put the classes of the button on the link:

```tsx
import { cn } from 'cn';

import { buttonVariants } from '@zukhruf/shadcn';

<Link
  href="/settings"
  className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
>
  Settings
</Link>;
```

Use `cn` around `buttonVariants`. `Button` merges the classes that conflict through `cn`, which uses tailwind-merge. Without `cn`, the classes that conflict stay on the link, and the link looks different from a button. In one app, the link had a radius of 10px, not 8px, and it was 2px wider than the button.

## Use the components well

- **Use a component of the package first.** Before you write a new component, look for one in this package. Use it when it does the job.
- **Keep your own components in the app.** A component that you make from the components of this package belongs to the app. Do not add it to this package. The sync writes over the generated source, and the package holds only the components of shadcn/ui.
- **Remove the outline of a `Card` with `ring-0`.** `Card` draws its outline with `ring-1`, not with a border. Thus `border-0` does not remove the outline.
- **Use the standard names of the theme variables.** Set `--primary`, `--background` and the other variables of the [theme](#set-the-theme). Do not add a brand prefix, for example `--acme-primary`. The components read only the standard names.
- **Put a `DropdownMenuLabel` in a `DropdownMenuGroup`.** `DropdownMenuLabel` uses `Menu.GroupLabel` of Base UI, and that component reads the context of a group. A label outside a group throws Base UI error #31, and the full menu stops. Radix UI accepted a label outside a group, thus an app that moves from Radix UI must find these labels. text2sql found one when it moved.

  ```tsx
  <DropdownMenuContent>
    <DropdownMenuGroup>
      <DropdownMenuLabel>Account</DropdownMenuLabel>
      <DropdownMenuItem>Profile</DropdownMenuItem>
    </DropdownMenuGroup>
  </DropdownMenuContent>
  ```

- **Put each `SelectItem` in a `SelectGroup`, and each `CommandItem` in a `CommandGroup`.** The list of `SelectContent` and `CommandList` have no padding. `SelectGroup` and `CommandGroup` give the `p-1` (`src/components/select.tsx`, `src/components/command.tsx`). Without a group, the items touch the edge of the popup, and `alignItemWithTrigger` moves the select popup about 5px off its trigger. text2sql put 58 Selects in a `SelectGroup` for this (text2sql 3e13c74f2). The `react` concept of `@zukhruf/eslint` refuses an item outside a group with `zukhruf/require-select-group` (b06049b1) and `zukhruf/require-command-group` (dd748598).

  ```tsx
  <SelectContent>
    <SelectGroup>
      <SelectItem value="light">Light</SelectItem>
      <SelectItem value="dark">Dark</SelectItem>
    </SelectGroup>
  </SelectContent>
  ```

- **Pick a date with `Popover` and `Calendar`.** Do not use `<input type="date">` or `Input type="date"`. The browser draws their popup, and it does not follow the theme, the direction or the language of the app. shadcn/ui ships the date picker as example code only: the base-nova registry has `calendar` and `calendar-example`, and no `date-picker` item. Thus the app composes it from `Popover`, `PopoverTrigger`, `PopoverContent` and `Calendar`, and keeps it in the app. Know these traps:
  - `Calendar` submits nothing. Put the day in a hidden input as `yyyy-MM-dd`, so `FormData` keeps working. Build the string from the local day (`getFullYear`, `getMonth`, `getDate`). `toISOString()` gives the day in UTC, which is the day before or after in many time zones.
  - Set a bound with `disabled`, for example `disabled={{ after: today }}`, not with `max`.
  - For a birth date, set `captionLayout="dropdown"` with `startMonth` and `endMonth`, so the user picks the year from a list.
  - For another language, pass a locale of `react-day-picker/locale` and the `dir` of the page, for example `locale={ar} dir="rtl"`.
  - For a date and a time, put an `Input type="time"` beside the calendar, as the example of shadcn/ui does.

  `zukhruf/no-native-control` of `@zukhruf/eslint` refuses a date, checkbox, radio or range `<input>`, and names the component to use.

  ```tsx
  const today = new Date();
  const [born, setBorn] = useState<Date>();
  const value = born
    ? `${born.getFullYear()}-${String(born.getMonth() + 1).padStart(2, '0')}-${String(born.getDate()).padStart(2, '0')}`
    : '';

  <Popover>
    <PopoverTrigger render={<Button variant="outline" />}>
      {born ? born.toLocaleDateString() : 'Pick a date'}
    </PopoverTrigger>
    <PopoverContent className="w-auto p-0">
      <Calendar
        mode="single"
        selected={born}
        onSelect={setBorn}
        disabled={{ after: today }}
        captionLayout="dropdown"
        startMonth={new Date(today.getFullYear() - 120, 0)}
        endMonth={today}
      />
    </PopoverContent>
  </Popover>
  <input type="hidden" name="birthDate" value={value} />
  ```

- **Give a `SelectTrigger` the width that you need.** `SelectTrigger` is `w-fit` (`src/components/select.tsx`). An app that moves from an old copy adds `w-full` where the old copy had it. The migrations of the apps found this.
- **Mount one `Toaster`.** By default, each `Toaster` reads the one `toast` manager of the package (`toastManager = toast` in `src/components/toast.tsx`). An app that moves from an old copy moves all of its toasts in one commit, and never mounts two Toasters at once.
- **Know that the stylesheet changes the `data-*` variants of your own classes too.** `theme.css` imports `shadcn/tailwind.css`, and its `@custom-variant` rules redefine `data-open`, `data-closed`, `data-checked`, `data-unchecked`, `data-selected`, `data-disabled`, `data-active`, `data-horizontal` and `data-vertical` (`node_modules/shadcn/dist/tailwind.css`, `shadcn@4.23.0`). Stock Tailwind CSS makes `data-selected:` match an element that has the attribute, with any value ([Tailwind CSS: data attributes](https://tailwindcss.com/docs/hover-focus-and-other-states#data-attributes)). With the stylesheet, `data-selected:` matches only `[data-selected="true"]`. `data-open:`, `data-closed:`, `data-checked:`, `data-unchecked:`, `data-disabled:` and `data-active:` do not match the value `"false"`, and all of them except `data-disabled:` also match the same value of `data-state`, for example `[data-state="open"]`. `data-horizontal:` and `data-vertical:` match `[data-orientation="horizontal"]` and `[data-orientation="vertical"]`. These rules apply to each class of the app, not only to the components. For a different value, write the full form, for example `data-[selected=false]:`.
- **Show an error at the place where it occurs.** Show a form error or a field error next to the field or the action that failed, for example with `FieldError`. Show the error of a background task or of a mutation as a toast. Use `toast` and `Toaster` of this package, which use the toast of Base UI.

## Join class names in your own components

An app that writes its own components often needs `cn`, the function that joins class names. Import it from the `cn` package:

```tsx
import { cn } from 'cn';
```

This package does not export `cn`. Each symbol has one home ([zukhruf ADR 0001](../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md), rule 6).

## Import all components from the one entry

The package has one entry, `@zukhruf/shadcn`. It exports all components, all hooks and the hand-written modules, for example `SIDEBAR_COOKIE_NAME`. There are no subpaths such as `@zukhruf/shadcn/button`.

- A development server and plain Node.js load all components and their dependencies.
- A production bundle has only the components that the app uses. The `sideEffects` field of `package.json` lets the bundler remove the others.
- The bundler resolves each import of the entry before it removes code. Thus the app needs the peers of all dependencies, also when it does not use the component. The package lists `react-is`, a peer of `recharts`, as its own dependency. Then an app builds also when npm does not install peers, for example with `legacy-peer-deps=true`.
- The stylesheet gives the classes of all components, also of the components that the app does not use. An app that uses only `Button` and `Dialog` got 212 kB of CSS (31 kB with gzip) on 2026-10-15.

See [ADR 0002](./docs/adr/0002-one-entry-and-private-imports-between-the-components.md).

## What the package does not do

- **It does not export `cn`.** Import `cn` from the `cn` package. Each symbol has one home ([zukhruf ADR 0001](../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md), rule 6).
- **It has no subpaths.** An app imports each component from the one entry ([ADR 0002](./docs/adr/0002-one-entry-and-private-imports-between-the-components.md)).
- **It does not hold the components of an app.** A component that an app makes from these components stays in the app. The sync writes over the generated source, and the package holds only the components of shadcn/ui ([ADR 0001](./docs/adr/0001-the-shadcn-cli-writes-the-source-and-the-commit-pins-it.md)).
- **It does not let an app change the preset.** The class strings of each component contain nova. An app changes only the theme ([ADR 0004](./docs/adr/0004-the-components-use-base-ui-and-the-nova-preset.md)).
- **It does not set `--destructive-foreground`, `--success`, `--warning` or `--font-heading`.** An app that needs one sets it and maps it in its own `@theme inline` block, or, for `--success` and `--warning`, imports `@zukhruf/ui/styles.css` (see [Set the theme](#set-the-theme)).

## Who uses it

Each app imports the stylesheet in its Tailwind CSS file and the components from the entry. A library, such as blackboard `packages/annotation` or deepagents `packages/react/genai`, imports only the components, and the app that hosts it imports the stylesheet.

| Consumer                                                                   | How                                                                                                                                                 | Record                      |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| sdk-it `packages/apiref`                                                   | `@import '@zukhruf/shadcn/styles.css'` in `app/styles.css`. It replaced both shadcn copies of the repo.                                             | sdk-it 245d1b7              |
| blackboard `apps/web`, `packages/annotation`                               | It replaced the local shadcn copy, and the Radix UI components of `annotation`.                                                                     | blackboard e6323a0, dcb9449 |
| deepagents `packages/devtool/host`, `packages/react/genai`                 | It replaced `@deepagents/react-shadcn`. `react-genai` has the package as a peer dependency (f7ceed16).                                              | deepagents 65b7db3a         |
| text2sql, its frontends and UI packages, for example `apps/authx/frontend` | `@import "@zukhruf/shadcn/styles.css"` in `src/styles.css`. About 25 commits, one for each project, replaced the copy, and the last one deleted it. | text2sql c0c95b42           |
| factory `apps/factory/web`                                                 | The shadcn components of the app come from the entry, for example in `src/app/routes/Layout/Layout.tsx`.                                            | factory f1513cc             |
| context-compiler `apps/desktop`                                            | `@import '@zukhruf/shadcn/styles.css'` in `src/renderer/styles.css`. The page uses, for example, `Item`, `Alert`, `Spinner` and `Sidebar`.          | context-compiler 37b3051    |
| theagentlab `apps/hackathon`                                               | `@import '@zukhruf/shadcn/styles.css'` in `src/styles.css`. `Select` replaced four native `<select>` elements.                                      | theagentlab 640ddd6         |

## API

The entry (`src/index.ts`) has one `export *` line for each file of 63 components, two hooks and one hand-written module. The component files are in `src/components`: `accordion`, `alert-dialog`, `alert`, `aspect-ratio`, `attachment`, `avatar`, `badge`, `breadcrumb`, `bubble`, `button-group`, `button`, `calendar`, `card`, `carousel`, `chart`, `checkbox`, `code-block`, `collapsible`, `combobox`, `command`, `context-menu`, `dialog`, `direction`, `drawer`, `dropdown-menu`, `empty`, `field`, `hover-card`, `input-group`, `input-otp`, `input`, `item`, `kbd`, `label`, `marker`, `menubar`, `message-scroller`, `message`, `native-select`, `navigation-menu`, `pagination`, `popover`, `progress`, `questionnaire`, `radio-group`, `resizable`, `scroll-area`, `select`, `separator`, `sheet`, `sidebar`, `skeleton`, `slider`, `spinner`, `switch`, `table`, `tabs`, `textarea`, `toast`, `toggle-group`, `toggle`, `tooltip` and `trace`. Each file holds the components of the registry item with the same name, and exports each of its top-level declarations, except a name that a hand-written module exports. Thus the entry also gives a name to each type and value that a component uses and shadcn/ui keeps private, for example `CarouselProps`, `alertVariants` and `useChart`. [etc/shadcn.api.md](./etc/shadcn.api.md) lists them all.

The hooks and the hand-written module:

```ts
// src/hooks/use-mobile.ts
export const MOBILE_BREAKPOINT = 768;
// true when the window is narrower than 768px; it changes when the width crosses 768px.
export function useIsMobile(): boolean;

// src/hooks/use-highlighted-code.ts
// One node for each line of `value`, highlighted with Shiki for `language`.
// Until the highlighter of the language loads, each line is plain text.
export function useHighlightedCode(
  value: string,
  language: string,
): React.ReactNode[];

// src/hand-written/sidebar-cookie.ts
// The cookie in which SidebarProvider keeps its open state.
export const SIDEBAR_COOKIE_NAME = 'sidebar_state';
```

## Documentation

**Decisions**: the [architecture decision records](./docs/adr) tell why the design is as it is.

1. [The shadcn CLI writes the source, and the commit pins it](./docs/adr/0001-the-shadcn-cli-writes-the-source-and-the-commit-pins-it.md)
2. [One entry, and private imports between the components](./docs/adr/0002-one-entry-and-private-imports-between-the-components.md)
3. [The stylesheet registers its own source and keeps its patches in layers](./docs/adr/0003-the-stylesheet-registers-its-own-source-and-keeps-its-patches-in-layers.md)
4. [The components use Base UI and the nova preset](./docs/adr/0004-the-components-use-base-ui-and-the-nova-preset.md)
5. [The default theme is in `@layer base`](./docs/adr/0005-the-default-theme-is-in-layer-base.md)
6. [A host gets its looks through theme tokens and data-attribute patches](./docs/adr/0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md)

## Development

This package is part of the [zukhruf](../../README.md) workspace. Run the commands from the workspace root.

```sh
npm install
npx nx run shadcn:sync        # writes the generated source again with the shadcn CLI
npx nx run shadcn:test        # builds, then runs the tests
npx nx run shadcn:typecheck   # formats, lints, then type checks
npx nx run shadcn:build       # compiles src/ to dist/
```

```
src/
  components/   generated: one file for each component
  hooks/        generated: the hooks that the components use
  lib/          generated: the helpers that the components use
  index.ts      generated: the entry
  hand-written/ written by hand: the exports that the generated source does not give
scripts/        written by hand: the step of the sync that exports each declaration
theme.css       generated: the CSS variables and the dark variant; imports shadcn/tailwind.css
styles.css      written by hand: imports theme.css, registers dist, holds the patches
components.json the configuration of the shadcn CLI
```

### The generated source

The shadcn CLI writes `src/components`, `src/hooks`, `src/lib`, `src/index.ts` and `theme.css`. Do not edit these files. The next sync writes over them, and the edit is lost. See [ADR 0001](./docs/adr/0001-the-shadcn-cli-writes-the-source-and-the-commit-pins-it.md).

- The lint rules and the TypeScript flags that the stock code fails are off. These exceptions apply only to the generated source.
- To change what a component does, add a patch to `styles.css`, in a layer.

### Sync

`nx run shadcn:sync` writes the generated source again. It uses `shadcn@4.23.0` and the live registry of shadcn/ui. The registry has no versions, so a sync on a different day can write different source. Read the diff before a commit.

The sync does these steps, in this order:

1. It resets `theme.css` to one line: `@import "tw-animate-css";`.
2. It runs `shadcn add index`, then `shadcn add --all`. `components.json` sets `"rtl": true`, so the CLI writes logical classes.
3. It puts the `:root` rule and the `.dark` rule of `theme.css` into `@layer base`. The CLI writes them outside of a layer.
4. It writes `src/index.ts`: one `export *` line for each component, each hook and each hand-written module.
5. It runs `scripts/export-declarations.ts`, which adds `export` to each top-level declaration of `src/components` and `src/hooks` that has none. It leaves a name private when a module of `src/hand-written` exports it. It stops the sync, with the file and the name, when it cannot export a declaration without a second export of another name. See [ADR 0001](./docs/adr/0001-the-shadcn-cli-writes-the-source-and-the-commit-pins-it.md).
6. It type checks the source. Two files that declare one name stop the sync here with TS2308, because `export *` gives neither of them.
7. It fixes the generated source with ESLint and formats it with Prettier.

To run steps 5 to 7 on the files on disk, with no network, run this in `packages/shadcn`:

```sh
node scripts/export-declarations.ts && npx tsc --noEmit -p tsconfig.lib.json && npx eslint --fix src && npx prettier --write src
```

Known facts about the sync:

- `theme.css` keeps the line `@import "shadcn/tailwind.css";`. That file holds the variants and the animations of the components, for example `data-open`. The sync does not copy it. The `shadcn` package is a dependency of this package, so npm installs the file with it, and a new version of `shadcn` gets to each app through npm.
- `src` does not import `date-fns`, but `date-fns` stays a dependency. The `calendar` item of the registry declares it.
- One sync in four failed one time, and the cause is not known. A second run passed.
