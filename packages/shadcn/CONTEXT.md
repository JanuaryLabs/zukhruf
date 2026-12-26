# Shadcn

React components for an app. The shadcn CLI writes the components, and this package ships them with one entry and one stylesheet. An app imports the components and the stylesheet, and sets its own theme.

## Language

**Component**:
One React component of shadcn/ui, for example `Button` or `DialogContent`. One file in `src/components` holds the components of one registry item, for example `dialog.tsx` holds `Dialog`, `DialogTrigger` and `DialogContent`.
_Avoid_: Primitive (a primitive is a part of the headless library), widget, element (an element is a DOM element)

**Registry**:
The live service of shadcn/ui at `https://ui.shadcn.com/r`, from which the shadcn CLI downloads each item. An item is a set of files and dependencies, for example `calendar`. The registry has no versions.
_Avoid_: Catalog, repository (the git repository of shadcn/ui is a different thing)

**Headless library**:
The library that gives the behavior and the accessibility of a component, with no styles. This package uses Base UI. The other headless library of shadcn/ui is Radix UI.
_Avoid_: Primitives, base (zukhruf uses base for its lowest layer), UI library

**Preset**:
The visual design that the class strings of the components contain: the sizes, the spacing, the corners and the rings. This package uses nova. The preset is fixed when the CLI writes the source, and an app cannot change it.
_Avoid_: Style (the `style` field of `components.json` names the headless library and the preset together, as `base-nova`), theme

**Theme**:
The values of the CSS variables, for example `--primary` and `--radius`. The `.dark` class selects the dark values. `theme.css` sets the default values in `@layer base`. An app changes the theme when it sets the variables after the import of the stylesheet, outside of a layer or in `@layer base`. The theme also covers density and the field labels: `--control-height`, `--control-height-sm` and `--control-background` set the height and the background of the controls, `--field-label-foreground` and `--field-label-font-size` the colour and the size of a field label, and a subtree can set a second value ([ADR 0006](./docs/adr/0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md)). The stylesheet does not set them; each patch that reads one falls back to the value of nova.
_Avoid_: Preset, tokens, skin. `theme.css` is the generated file that sets the default theme.

**Generated source**:
The files that the shadcn CLI writes: `src/components`, `src/hooks`, `src/lib`, `src/index.ts` and `theme.css`. Nobody edits them by hand. The commit pins them.
_Avoid_: Vendored code (a person updates vendored code by hand), copy (each app kept a copy before this package)

**Sync**:
The run of `nx run shadcn:sync`. It writes the generated source again from the registry, with `shadcn@4.23.0`. A person reads the diff before a commit.
_Avoid_: Update (npm updates dependencies), build (the build compiles the generated source), regenerate

**RTL mode**:
The mode of the shadcn CLI that writes logical classes in place of classes that name left or right, for example `ps-2.5` in place of `pl-2.5`. `"rtl": true` in `components.json` turns it on, and the sync uses it since commit 8bf86523. A test of `src/styles.test.ts` fails when the built CSS has no logical classes, so a sync without RTL mode fails.
_Avoid_: RTL patch (the mode mirrors the components; two patches put back the physical side of a `Sheet` and a `Drawer` where the mode mirrors only half of it, one turns the chevron of a `Trace` row that the mode left out, and one defines `origin-start` and `origin-end`, two classes that the mode writes and Tailwind CSS does not have), mirror block, direction (`dir` and `DirectionProvider` set the direction of a page)

**Logical class**:
A Tailwind class that names a side by the direction of the text, not by left or right, for example `ps-2.5`, `end-2` and `text-start`. It sets a CSS logical property, for example `pe-8` sets `padding-inline-end` ([CSS Logical Properties and Values](https://www.w3.org/TR/css-logical-1/)). Thus a component mirrors itself in a right-to-left page.
_Avoid_: RTL class (the class works in both directions), directional class

**Patch**:
A CSS rule in `styles.css`, in a layer, that changes what stock shadcn/ui does. There are sixteen patches: the pointer cursor on buttons, the look of a disabled button that stays focusable, the cap on the height of a dialog, the width of the mobile sidebar, the direction of a menu shortcut, the height of a tabs list that wraps, the inline padding of a select popup, the `origin-start` and `origin-end` utilities of the drawer, the control tokens, the field label tokens, the width of a `ToggleGroup` in a vertical `Field`, the colour of the description of a destructive `Alert`, the slide and the edge line of a side `Sheet` on a right-to-left page, the edge of a side `Drawer` on a right-to-left page, the pulse of a loading icon under reduced motion, and the chevron of a closed `Trace` row on a right-to-left page. A utility class of an app still wins over the cursor, the disabled button, the cap, the shortcut, the select popup and the `Trace` chevron. The width patch, the tabs patch, the control tokens, the field label tokens, the `ToggleGroup` patch, the `Alert` patch, the `Sheet` patch, the `Drawer` patch and the loading icon patch are in `@layer utilities`, because each must win over a utility class of the component. A token patch, the `ToggleGroup` patch, the `Alert` patch, the `Sheet` patch, the `Drawer` patch and the loading icon patch are keyed on the nova class that they replace, so a host class that tailwind-merge swaps in for that class turns the patch off; the loading icon patch also leaves out a `Spinner` with a `motion-reduce:animate-*` class; when nova has no such class, a token patch has no specificity.
_Avoid_: Override, hack

**Private import**:
An import specifier that starts with `#`, for example `#components/button`. The `imports` field of `package.json` maps it to a file. Only files in this package can resolve it, so it is not public API. Node.js calls this feature subpath imports. The components use private imports to import each other.
_Avoid_: Alias (the `aliases` of `components.json` give the CLI these specifiers), internal import, self-reference (a self-reference uses the package name and needs a public subpath)

**Hand-written module**:
A file in `src/hand-written` that a person writes. It exports a value that an app needs and that the generated source does not give to a server: a value that the generated source has, for example `SIDEBAR_COOKIE_NAME`, or a name that the patches of the stylesheet read, for example the `data-variant` names of [ADR 0006](./docs/adr/0006-a-host-gets-its-looks-through-theme-tokens-and-data-attribute-patches.md). The sync exports each other top-level declaration of the generated source, and leaves the names of these modules private there. The sync never changes a hand-written module, and it adds one `export *` line for it to the entry. A test makes sure that the value is the same as the value in the generated source or the stylesheet.
_Avoid_: Patch (a patch is a CSS rule), own code, custom component (custom components belong to the app)

**Entry**:
The one public module of the package: `@zukhruf/shadcn`. It exports each component, each hook and each hand-written module. The `exports` field of `package.json` also has `./styles.css`, which is the stylesheet, not an entry.
_Avoid_: Barrel, subpath, index (`src/index.ts` is the file of the entry)

**Stylesheet**:
`styles.css`, the one CSS file that an app imports. It imports `theme.css`, registers the `dist` folder with `@source`, and holds the patches. A person writes it, and the sync never changes it.
_Avoid_: Theme (the stylesheet holds more than the theme), CSS bundle
