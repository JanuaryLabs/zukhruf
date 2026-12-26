# The stylesheet registers its own source and keeps its patches in layers

Amended on 2026-12-26 (#11175): there is a sixteenth patch. A disabled button that stays focusable looks disabled. For `focusableWhenDisabled`, Base UI writes `data-disabled` and `aria-disabled` on the button and not the `disabled` attribute, so `disabled:opacity-50` and `disabled:pointer-events-none` of `Button` do not apply, and the button looked enabled. The patch gives `.group/button[data-disabled]` the same two values. It is in `@layer components`, because no utility of the component sets them in this state, so a utility class of the app still wins.

Amended on 2026-12-25 (#6494): there is a fifteenth patch. On a right-to-left page it turns the chevron of a closed `Trace` row around. The RTL mode of the shadcn CLI writes `rtl:rotate-180` on the chevrons of the other components, and the registry item of `Trace` has none (read on 2026-12-25). The chevron is an svg in a `TraceIcon`, and nova turns the `TraceIcon` by 90 degrees in an open row:

- **`rtl:rotate-180` on the svg**, as the RTL guide of shadcn/ui writes it for an icon that stands still. The two turns add up to 270 degrees, so an open row points up. The rule must then leave out an open row, and the chevron turns through two elements when the row opens.
- **The half turn on the `TraceIcon`.** This option was selected. One element has one turn: 180 degrees closed and 90 degrees open. The RTL example of the sidebar of shadcn/ui (`sidebar-rtl.tsx`) has these two values on one element too. The turn from closed to open is then the mirror image of the turn on a left-to-right page.

The patch is in `@layer components`, because no utility of the component sets the turn of a closed row. nova's class for an open row is in `@layer utilities`, so it wins, and so does a utility class of the app. The patch is keyed on that class, `group-aria-expanded/trace-collapsible-trigger:rotate-90`, so another `TraceIcon` does not turn. The `rtl` variant also matches a `Trace` with `dir="ltr"` inside a right-to-left page, so the rule leaves it out, as the rule for the swipe handle of the `Drawer` does.

Amended on 2026-12-25 (#10122): there is a fourteenth patch. Under `prefers-reduced-motion: reduce` it gives the `Spinner` and the icon of a loading toast `--animate-pulse`, the animation of the `Skeleton`, where nova turns them with `animate-spin`. The leading kits do not agree on one form, so Ezz chose between them on 2026-12-25, and the standards support the choice:

- **An icon that stands still** (the `motion-safe:animate-spin` example of Tailwind CSS, and Material UI when its theme sets `reducedMotion: 'system'`). It can look stuck. WCAG 2.2 lets a loading animation count as essential only "if interaction cannot occur during that phase for all users and if not indicating progress could confuse users or cause them to think that content was frozen or broken" (success criterion 2.2.2, note 4). A loading toast or one loading button blocks nothing else, so the note does not cover them, but it names the risk of a still icon.
- **A slower turn** (Bootstrap and Fluent UI). It is still a rotation, the movement that the person asked to reduce.
- **A change of opacity** (the `Spinner` of Radix Themes, for everyone, and the `dissolve` example of MDN for this media feature). This option was selected. The definition of motion animation in WCAG 2.2 leaves out changes of opacity, and the icon still shows that work goes on.

For the same reason the `animate-pulse` of the `Skeleton` stays as it is. The patch is in `@layer utilities`, keyed on nova's class `animate-spin` as [ADR 0006](./0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md) says, with `[data-slot="spinner"]` or the parent `[data-slot="toast-icon"]` as the attribute more. The icon of the toast has no `data-slot`, so its parent is the key. An app's copy of the kit's `ToastIcon` has the same parent, so its loading icon gets the patch too; any other icon of an app does not. tailwind-merge keeps `animate-spin` beside a `motion-reduce:animate-*` class of the app, so the patch leaves out a `Spinner` with such a class with `:not()`, and the class of the app wins.

Amended on 2026-12-25 (#5232): there is a thirteenth patch. It gives a `ToggleGroup` in a `Field` that stacks its children its `w-fit` back, where the `*:w-full` of the `Field` stretched it. It is keyed on both classes, as [ADR 0006](./0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md) says, but it does not have one attribute more:

- **One attribute more, in a `@layer utilities` block.** It beats `*:w-full`, but also each width that the app writes with a variant on the group or on the `Field`, for example `md:size-40` or `md:*:w-80`. Each such form then needs its own `:not()`, and the list is never complete.
- **No specificity, or an earlier layer.** The patch loses to `*:w-full` and does nothing.
- **The specificity of one class, in a `@layer utilities` block.** The block comes after the utilities of Tailwind CSS, so it still beats `md:w-40`.
- **The place of `*:w-full` itself.** This option was selected. The patch is a `@utility`, as `origin-start` is, and `@source inline` makes Tailwind CSS emit it with the `*` variant. Tailwind CSS sorts it by variant, property and name, so it comes right behind `*:w-full` and before each `md:` or arbitrary variant, and `:not(&)` gives it the same specificity. Its name is `w-full-own`, because a name that starts with `w-full` leaves no room for the name of a width of an app, such as `w-nav`; a test checks the place. Tailwind CSS has `@source inline` since 4.1, and 4.0 refuses the whole stylesheet with it. The peer range is `^4.3.0`, because the components also use `scrollbar-*` classes, which Tailwind CSS has since 4.3.

Only the `ToggleGroup` has the patch, because shadcn/ui puts it in a vertical `Field` itself (`toggle-group-font-weight-selector`). Its examples put a `Checkbox` and a `RadioGroupItem` in a horizontal `Field`, and a `Calendar` in a `Card` or a `Popover`. A `SelectTrigger` and a `NativeSelect` are `w-fit` too, but a form lines them up with its inputs, so they fill the `Field`. A `ButtonGroup` with an `Input` fills it for the same reason. A `ButtonGroup` of buttons only is stretched as the `ToggleGroup` was, and it is not fixed.

Amended on 2026-12-25 (#6324, #10105): there are an eleventh and a twelfth patch, for a left or right `Sheet` and a left or right `Drawer` on a right-to-left page. The RTL mode of the shadcn CLI mirrors one half of each: the slide and the edge line of the `Sheet` and not its place, and the place of the `Drawer` and not its transforms. The side is physical in both, so each patch puts the mirrored half back:

- shadcn/ui treats `side` as physical. Its CLI leaves `left-0` and `right-0` alone under `data-[side=left]` and `data-[side=right]`, its RTL example writes `side={dir === "rtl" ? "left" : "right"}`, and its sidebar guide writes `<Sidebar dir="rtl" side="right">`. The desktop sidebar sits on the physical side, so a mirrored `Sheet` would put the mobile sidebar on the other edge.
- Base UI 1.9.0 treats `swipeDirection` as physical. A left drawer closes only on a swipe to the left (`getDisplacement`), and it does not read `DirectionProvider`. A mirrored drawer would sit on the right edge and close on a swipe into the window, and CSS cannot change that. Logical values are an open request (mui/base-ui#4402).

shadcn/ui has the drawer open as #12847, with a pull request that keeps the physical edge (#12859), not merged on 2026-12-25. When a sync brings it, the classes that the rules for the place, the scale origin, the corners, the edge line and the bleed are keyed on go, their tests fail, and those rules go. The rule for the swipe handle stays, because the pull request does not change the row. That rule also has the handle itself, which has no class for the row to key on. Both patches are in `@layer utilities`, and each other rule is keyed on the class it replaces and has one class or attribute more. The rule for the swipe handle leaves out a `Drawer` with `dir="ltr"` inside a right-to-left page: the `rtl` variant matches it, but its row already runs from the left. The other rules set physical values, so they reach that `Drawer` or `Sheet` as the `rtl:` classes of the CLI do.

Amended on 2026-12-25 (#9840): there is a tenth patch. It gives the description of a destructive `Alert` the full `--destructive`, where nova gives it 90%. On the light card, axe-core reads 4.496:1 for the 90% and 4.77:1 for the full colour, and WCAG 2.2 asks for 4.5:1. The patch is in `@layer utilities`, keyed on nova's class as [ADR 0006](./0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md) says: the class `group/alert` with the class `*:data-[slot=alert-description]:text-destructive/90`, and its child `[data-slot="alert-description"]`. Each class string of `alertVariants()` starts with `group/alert`, so an element that takes the classes of an `Alert` gets the colour too. nova's rule has the specificity of a class and an attribute, and the patch has one class more. The token `--destructive` stays, because it is generated and it colours each destructive surface.

Amended on 2026-12-24 (#6447) for the number of patches. The stylesheet holds nine patches: the six below and three more. Two of the three read theme tokens, one for the height and background of the controls (#4994) and one for the colour and size of the field labels (#5032); both are in `@layer utilities` ([ADR 0006](./0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md)). The third adds the classes `origin-start` and `origin-end`, which `Drawer` uses and Tailwind CSS does not have (#6447). It is two `@utility` rules, which Tailwind CSS puts in `@layer utilities`, so each patch is still in a layer.

Tailwind CSS 4 makes a class only when it finds the class name in a file that it scans. By default, it scans the files of the app. The class strings of the components are in `dist` of this package, in `node_modules`. When Tailwind CSS does not scan them, the app gets components with no styles.

Thus the stylesheet registers the folder itself:

```css
@import './theme.css';
@source "./dist";
```

Tailwind CSS 4.3.3 gives this evidence:

- An `@source` in an imported file resolves from that file, not from the file of the app (`at-import.test.ts:483` in the Tailwind CSS repository). Thus `./dist` is the `dist` of this package, at each place where npm installs it.
- Tailwind CSS scans a base under `node_modules` as External, and it does not obey `.gitignore` there (changelog 4.1.0, #17255, and 4.3.1, #20214).
- `./styles.css` is in the `exports` of `package.json`. Vite stops with an error for a subpath that `exports` does not list.

The stylesheet also holds six patches: the pointer cursor on enabled buttons, the cap on the height of a dialog, the width of the mobile sidebar, the height of a tabs list that wraps, the reading direction of a menu shortcut, and the inline padding of a select popup. The base-nova button has no `cursor-pointer` class. The base-nova dialog has `data-slot="dialog-content"`, but no `max-h` or `overflow` class. On a small screen, the sidebar is in a `Sheet`, and the class `data-[side=left]:w-3/4` of the `Sheet` wins over the class `w-(--sidebar-width)` of the sidebar. The tabs list has `group-data-horizontal/tabs:h-8`, which Tailwind CSS emits after an app's `h-auto`, so a list that the app lets wrap keeps 32px and its second row overlaps what follows (#4982, found in Meddit). A shortcut such as ⌘P must read left to right also in a right-to-left menu. A select popup opened with `alignItemWithTrigger`, the default of `SelectContent`, sat 1px off its trigger, to the right in a left-to-right page and to the left in a right-to-left page, and a sliver of what is under the popup showed at its edge (#4996, found in Meddit). Base UI lines up the text of the selected item with the text of the trigger's value. The trigger's text starts after a 1px border and `ps-2.5`, 11px. The popup draws its edge with `ring-1`, a shadow and not a border, so the item's text started after the group's `p-1` and the item's `ps-1.5`, 10px. Each patch is in a layer:

- The cursor is in `@layer base`.
- The cap is in `@layer components`.
- The width is in `@layer utilities`, with the selector `[data-slot="sidebar"][data-mobile="true"][data-side]`.
- The wrapping tabs list is in `@layer utilities`, with the selector `[data-slot="tabs-list"][data-orientation="horizontal"].flex-wrap`. It needs the app's `flex-wrap` class: on a list without it, `height: auto` would change what the triggers' `h-[calc(100%-1px)]` resolves against and move every single-row list by a pixel.
- The shortcut is in `@layer components`, with `unicode-bidi: plaintext`.
- The select popup is in `@layer components`, with `padding-inline: 1px` on `[data-slot="select-content"]`. The 1px stands for the trigger's border, on both sides, so the text of an item starts at 11px in both directions, and Base UI places the popup on the trigger's edges. The popup has no padding class, so no utility class of the component competes, and a utility class of the app still wins. A popup opened without `alignItemWithTrigger` is as wide as the trigger and in line with it, so the padding lines up its text with the trigger's text too. The label moves with the items. A separator's `-mx-1` still reaches the edge: the popup clips its overflow at the padding box, which is its border box.

A rule outside of a layer wins over each rule in a layer (MDN, `@layer`). Tailwind CSS puts its utility classes in `@layer utilities`. Thus a patch outside of a layer would win over each utility class of the app. In `base` and `components`, a patch comes before `utilities`, and a utility class of the app still wins.

The width patch must win over a utility class of the `Sheet`. A rule in `@layer components` cannot do this, because `utilities` comes after `components`. Thus the width patch is in `@layer utilities`. In one layer, the rule with the higher specificity wins. When the specificity is the same, the later rule wins. `data-[side=left]:w-3/4` has the specificity of two attributes. The patch has three attributes, so it wins also when a bundler changes the order of the rules. The sidebar does not give its `className` to the mobile `Sheet`, so no utility class of the app gets to that element. An app changes the mobile width with a rule outside of a layer.

An app must import the stylesheet with a plain `@import`. `@import '@zukhruf/shadcn/styles.css' layer(components)` puts all of the file into a layer, also its `@utility` and `@source` rules. Tailwind CSS refuses these rules in a layer. A build of an app on 2026-10-15 stopped with the error "`@utility` cannot be nested."

## Considered Options

- **Each app writes the `@source`**, for example `@source "../node_modules/@zukhruf/shadcn/dist";`. Each app must then know where npm puts the package, and that place changes with the layout of `node_modules`. An app that forgets the line gets components with no styles, and no error.
- **The stylesheet registers its own `@source`.** This option was selected.
- **The patches outside of a layer.** They would win over each utility class of the app.
- **The patches as edits of the class strings.** The sync writes over the generated source ([ADR 0001](./0001-the-shadcn-cli-writes-the-source-and-the-commit-pins-it.md)).
- **The patches in `@layer base` and `@layer components`.** This option was selected.

## Consequences

- An app writes two imports, and no `@source` for this package.
- The CSS of the app has the classes of all components, also of the components that the app does not use, because Tailwind CSS scans all of `dist`.
- An app must not import the stylesheet with `layer()`. The README tells this.
- A new patch goes into `styles.css`, in a layer.
- `theme.css` is generated source. `styles.css` is written by a person, and the sync never changes it.
