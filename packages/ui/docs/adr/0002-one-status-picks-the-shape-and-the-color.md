# One status picks the shape and the color

Corrected in part on 2026-12-25 (backlog #10122): the kit's `Spinner` no longer turns under `prefers-reduced-motion: reduce`. Since 1a10214e0 it fades in and out in place there. So one reason below against it for `in-progress`, that it does not stop for reduced motion, is no longer true. The option stays rejected for the other two: its `role="status"` and its English name "Loading".

Status: Accepted 2026-12-24 (backlog #10089).

Decision-makers: Ezz, on the API and on the change that a user sees ("Build as proposed", 2026-12-24); the context-compiler session that built it, on the drawing and the token values.

Four places drew the state of a thing as a mark, each in its own way: `StatusIndicator.tsx` and `SyncStatus` of text2sql, `STATUS_DOT` of factory, and the design of the Context Compiler page. In three of them a dot changed only its color, so a user who does not see the color has no signal. Some had no accessible name, and some tinted the text: a light green of 4.04:1 on white is under the 4.5:1 that WCAG AA asks for small text.

The design comes from the leading design systems, not from the copies.

## Decision

`@zukhruf/ui` exports `StatusIndicator` and the type `Status`.

- **One prop, `status`, picks the shape and the color.** No two statuses share a shape. Carbon, Primer and Geist also have one prop for both.
- **Text or a name is required, by type.** `children` is the text, and the mark is then hidden from a screen reader. `aria-label` is the name of a mark with no text. Carbon requires a `label` by type. Spectrum warns at run time when both are missing.
- **It has no variants.** There is no prop for the tone, the shape, the size, a pulse or a tooltip. The pill is a kit `Badge` around the indicator.
- **Only the mark has the color.** It needs 3:1, the limit for graphics. The text keeps the color around it. The color is in `fill` or `stroke`, not in `color`. A focused menu or select item of the kit sets the `color` of each element in it (`focus:**:text-accent-foreground`), so a mark drawn with `currentColor` lost its status color there.
- **The mark is `1em`, and `styles.css` holds it there.** Many components of the kit size each `svg` in them, for example `SidebarMenuButton` with `[&_svg]:size-4`, and `AttachmentMedia` with a rule of the specificity 0,3,1. The width and the height of the mark are `!important`, so they do not depend on the specificity or on the order of the rules.
- **A line does not break between the mark and the first word.** The `svg` is out of the flow, in the start padding of a box that holds only a word joiner (U+2060). The box is text, so no line breaks between it and the word.
- **`in-progress` turns with CSS, only under `prefers-reduced-motion: no-preference`.** It needs no clock.
- **`styles.css` sets `--success` and `--warning`.** The kit's README says that it does not set them, so the package that needs them brings the defaults. They are in `@layer base`, as the kit's theme is, so a value of the app wins.

## Considered Options

- **A variant of the kit's `Badge`.** A `Badge` is a pill, 20px high, so it does not fit a sentence or a row. The shadcn CLI writes its source ([shadcn ADR 0001](../../../shadcn/docs/adr/0001-the-shadcn-cli-writes-the-source-and-the-commit-pins-it.md)), so it cannot get a variant.
- **`tone` and `shape`, or `tone` and `busy`.** They allow a green cross and a busy error.
- **`label` with a `compact` flag, as in Carbon.** The flag decides what another field means. `children` or `aria-label` says it with no flag.
- **An `icon` prop.** The shape then no longer says the status.
- **A `tooltip` prop.** Carbon makes the mark a button for it, and a button cannot be in a row that is a button. The app puts a kit `Tooltip` on the row.
- **An `info` status.** It is a kind of message, not a state of a thing, and no copy uses it.
- **The icons of `lucide-react`.** They have no filled shape with a cut-out. A cut-out shows the surface below, so the mark needs no second color.
- **The kit's `Spinner` for `in-progress`.** It has `role="status"` and the English name "Loading", and it does not stop for reduced motion.
- **A `color` rule on the `svg`, with a higher specificity than the kit's rule.** The kit's rule also sets the `color` of the shape in the `svg`, and `currentColor` there is the color of the shape.
- **The `svg` in the line, with a word joiner after it.** WebKit breaks a line beside each `svg`, whatever is next to it.
- **The padding on the indicator, with the `svg` positioned in it.** An app can make the indicator a block, for example to truncate it. The mark then moves up by 1px or more at 14px.
- **Tailwind's 600 shades for the light tokens, as the kit's `--destructive` has.** green-600 is 2.95:1 and amber-600 is 2.93:1 on `--muted`, the color of a hovered row.

## Consequences

- A dot that was green becomes a check, and a tinted text becomes a text of the normal color. A user sees this when an app moves to the component.
- An app that sets its own `--success` and `--warning` keeps them, also when they are under 3:1. The app must check its own values.
- An indicator does not go on an inverse surface: a default `Badge`, a default `Button` or a tooltip. The marks have the colors for the normal surfaces of the theme. On a default `Badge` or `Button` the arc of `in-progress` has the color of the surface (1.00:1) in both themes, and in the dark theme all seven marks are under 3:1. So a kit `Badge` that holds an indicator uses `variant="outline"`.
- In a box that is narrower than the mark and the first word together, the word goes past the edge of the box. The line does not break between them.
- An app cannot change the width of the mark with a class or a rule of its own. It sets the text size.
- An empty string passes the type of `children` and of `aria-label`.

## Confirmation

Measured on 2026-12-24 with the built package in Chromium, in the light and the dark theme, at 14px and 12px:

- The seven marks stay different in grayscale, and with reduced motion at 12px on a screen of 1x. The arc has a gap of a quarter, and the ring has none.
- With reduced motion the `animation-name` of the arc is `none`. Without it, it is `spin`.
- The mark has the size of the text and its status color in each class string of the kit that names an `svg` or each descendant (74 strings in 35 files), also with the focus in it, and in the real `Attachment`, `Button`, `Badge` and `SidebarMenuButton`. Without `!important`, 427 of the 1134 marks had a wrong size. This was also measured in WebKit, but without the focus.
- In a sentence, no line broke between the mark and the first word at each width from 120px to 420px, in English, in Arabic, and with an English word in an Arabic sentence. WebKit gave the same result.
- In a focused `DropdownMenuItem` and a focused `SelectItem` the mark keeps its status color.
- The accessibility tree shows the text one time. It shows a mark with no text as an image with its name. A row button with the text "Mail" and such a mark has the name "Mail Up to date", with a space, also when both are inline.
- The contrast of the tokens is in the [README](../../README.md#the-success-and-warning-colors). It is from the WCAG formula on the values of the kit's `theme.css`.
- On an inverse surface, from the painted colors in Chromium: in the light theme only `in-progress` is under 3:1 (1.00:1 on a default `Badge` and `Button`, 1.10:1 on the color of the tooltip). In the dark theme all seven are: 1.00:1 to 2.29:1 on a default `Badge` and `Button`, and 1.21:1 to 2.77:1 on the color of the tooltip. Each other variant of `Badge` and `Button`, not hovered, gives 3.95:1 or more.
- A type probe compiled 3 good uses, and TypeScript 7.1.2 refused 6 bad ones: no text and no name, both, an unknown status, no status, `null` as the text, and `role="status"` with no text.

Sources of the leaders: Carbon [`IconIndicator`](https://github.com/carbon-design-system/carbon/blob/ea5518fc152ca5574fcbcf456fe51b35eb337faa/packages/react/src/components/IconIndicator/index.tsx), Spectrum 2 [`StatusLight`](https://github.com/adobe/react-spectrum/blob/5b5b089cd856dbf76a2b893fb75a588fb381838c/packages/@react-spectrum/s2/src/StatusLight.tsx) (lines 152-162 for the warning), Primer [`StateLabel`](https://primer.style/product/components/state-label/) and Geist [`StatusDot`](https://vercel.com/geist/status-dot).
