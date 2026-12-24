import assert from 'node:assert/strict';

/** Waits for the next animation frame, after each frame asked for before it. */
export function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/** Types text into a React input: the value setter of the prototype, then an input event. */
export function typeInto(input: HTMLInputElement, text: string): void {
  const { value } = Object.getOwnPropertyDescriptors(
    HTMLInputElement.prototype,
  );
  assert.ok(value.set, 'the prototype has a value setter');
  value.set.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function press(
  target: Element,
  key: string,
  init: KeyboardEventInit = {},
): void {
  target.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );
}

export function input(): HTMLInputElement {
  const element = document.querySelector('input');
  assert.ok(element, 'the input is rendered');
  return element;
}

// Happy DOM has no accessibility tree, so the name of the button is its text
// with each aria-hidden element left out and each labelled element read as
// its aria-label.
export function buttonName(): string | undefined {
  const button = document.querySelector('button')?.cloneNode(true);
  if (!(button instanceof HTMLElement)) return undefined;
  for (const hidden of button.querySelectorAll('[aria-hidden="true"]')) {
    hidden.remove();
  }
  for (const labelled of button.querySelectorAll('[aria-label]')) {
    labelled.replaceWith(` ${labelled.getAttribute('aria-label') ?? ''} `);
  }
  return button.textContent.replace(/\s+/g, ' ').trim();
}

/** The names of the status elements that are not inside an aria-hidden element. */
export function statusNames(): (string | null)[] {
  return [...document.querySelectorAll('[role="status"]')]
    .filter((status) => !status.closest('[aria-hidden="true"]'))
    .map((status) => status.getAttribute('aria-label'));
}
