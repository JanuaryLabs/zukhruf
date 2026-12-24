# Recipe: Show the state of a deployment

**Use case.** An app shows the state of a deployment in three places: a line of text, a pill in a table, and a row that has no room for a text. When each place picks its own color and words, they drift apart, and a dot with no name says nothing to a screen reader. Keep one map from the states of the app to a status and a text, and give it to `StatusIndicator` in each place.

**What you need.** `StatusIndicator` and the `Status` type of `@zukhruf/ui`, and `Badge` of `@zukhruf/shadcn`. The program renders to a string with `react-dom/server`, so it runs in Node with no browser.

The words in this document have one meaning each. See the glossary in [CONTEXT.md](../../CONTEXT.md).

## The steps

1. Write one map from each state of the app to `{ status, text }`. Check it with `satisfies Record<string, { status: Status; text: string }>`, so an unknown status does not compile.
2. Where the text fits, give it as `children`.
3. For a pill, put the same indicator in a `Badge` with `variant="outline"`.
4. Where only the mark fits, give the text as `aria-label`.

## The program

The program renders the three places and prints their markup. It removes the drawing and the classes from the output. It calls `createElement`, because Node does not run JSX; an app writes `<StatusIndicator status={status}>{text}</StatusIndicator>`.

```ts title="deploy-status.ts"
import { type ReactElement, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Badge } from '@zukhruf/shadcn';
import { type Status, StatusIndicator } from '@zukhruf/ui';

const DEPLOY = {
  queued: { status: 'neutral', text: 'Queued' },
  building: { status: 'in-progress', text: 'Building' },
  ready: { status: 'success', text: 'Ready' },
  failed: { status: 'error', text: 'Failed' },
} as const satisfies Record<string, { status: Status; text: string }>;

type DeployState = keyof typeof DEPLOY;

/** A line of text: the text is read, the mark is hidden. */
function DeployStatus({ state }: { state: DeployState }) {
  const { status, text } = DEPLOY[state];
  return createElement(StatusIndicator, { status, children: text });
}

/** The pill: a Badge around the same indicator. */
function DeployBadge({ state }: { state: DeployState }) {
  return createElement(
    Badge,
    { variant: 'outline' },
    createElement(DeployStatus, { state }),
  );
}

/** A row with no room for the text: the mark is an image with a name. */
function DeployRow({ app, state }: { app: string; state: DeployState }) {
  const { status, text } = DEPLOY[state];
  return createElement(
    'button',
    { type: 'button' },
    app,
    createElement(StatusIndicator, { status, 'aria-label': text }),
  );
}

/** The markup without the drawing and the classes, which are not the lesson. */
function print(name: string, element: ReactElement) {
  const markup = renderToStaticMarkup(element)
    .replaceAll(/<svg.*?<\/svg>/g, '<svg/>')
    .replaceAll(/ class="[^"]*"/g, '');
  console.log(`${name}\n  ${markup}`);
}

print('text', createElement(DeployStatus, { state: 'ready' }));
print('pill', createElement(DeployBadge, { state: 'failed' }));
print('mark only', createElement(DeployRow, { app: 'web', state: 'building' }));
```

Output:

```
text
  <span data-slot="status-indicator" data-status="success"><span data-slot="status-indicator-mark" aria-hidden="true"><svg/></span>Ready</span>
pill
  <span data-slot="badge" data-variant="outline"><span data-slot="status-indicator" data-status="error"><span data-slot="status-indicator-mark" aria-hidden="true"><svg/></span>Failed</span></span>
mark only
  <button type="button">web<span data-slot="status-indicator" data-status="in-progress" role="img" aria-label="Building"><span data-slot="status-indicator-mark" aria-hidden="true"><svg/></span></span></button>
```

## What the output shows

- `text`: the indicator holds the hidden mark and the word "Ready". A screen reader reads the word one time.
- `pill`: the `Badge` is around the indicator. The indicator is the same as in a line of text.
- `mark only`: the indicator has `role="img"` and the name "Building". The name joins the name of the button, and Chromium reads "web Building".

## Things to know

- **A list of indicators is not a live region.** Set `role="status"` only on one text that changes while the user watches.
- **`neutral`, `off` and `unknown` are three facts.** A queued deployment is `neutral`: its state is known. Use `off` for a thing that the user switched off, and `unknown` when nobody has a reading.
- **The app imports the stylesheet.** Without `@zukhruf/ui/styles.css` the marks have no size and no color ([Use it](../../README.md#use-it)).
