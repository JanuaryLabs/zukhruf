import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { Window } from 'happy-dom';

import { test } from '@zukhruf/parameterized-test';

import { buildAppStylesheet } from './testing/build-app-stylesheet.ts';

/**
 * The preludes of the blocks that enclose the first match of `rule`, the
 * outermost first, for example `['@layer utilities', '@media (hover: none)']`.
 */
function blocksAround(css: string, rule: RegExp) {
  const match = rule.exec(css);
  assert.ok(match, `The stylesheet must contain ${String(rule)}`);
  const enclosing: string[] = [];
  let prelude = '';
  for (const character of css.slice(0, match.index)) {
    if (character === '{') {
      enclosing.push(prelude.trim());
      prelude = '';
    } else if (character === '}') {
      enclosing.pop();
      prelude = '';
    } else if (character === ';') {
      prelude = '';
    } else {
      prelude += character;
    }
  }
  return enclosing;
}

/**
 * The name of the innermost `@layer` block that encloses the first match of
 * `rule`, or `undefined` when the rule is in no layer.
 */
function layerOf(css: string, rule: RegExp) {
  const layer = blocksAround(css, rule).findLast((block) =>
    block.startsWith('@layer '),
  );
  return layer?.slice('@layer '.length);
}

/**
 * Each style rule of `css`: its selectors, split at the commas of the list and
 * with their whitespace normalised, its own declarations, and the preludes of
 * the blocks that enclose it, the outermost first.
 */
function rulesOf(css: string) {
  const rules: {
    selectors: string[];
    declarations: string[];
    blocks: string[];
  }[] = [];
  const open: ((typeof rules)[number] | undefined)[] = [];
  const enclosing: string[] = [];
  let prelude = '';
  for (const character of css.replaceAll(/\/\*[\s\S]*?\*\//g, '')) {
    if (character === '{') {
      const trimmed = prelude.trim();
      const rule = trimmed.startsWith('@')
        ? undefined
        : {
            selectors: selectorsOf(trimmed),
            declarations: [],
            blocks: [...enclosing],
          };
      if (rule) rules.push(rule);
      open.push(rule);
      enclosing.push(trimmed);
      prelude = '';
    } else if (character === '}') {
      enclosing.pop();
      open.pop();
      prelude = '';
    } else if (character === ';') {
      open.at(-1)?.declarations.push(prelude.trim());
      prelude = '';
    } else {
      prelude += character;
    }
  }
  return rules;
}

function selectorsOf(list: string) {
  const selectors: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of list) {
    if (character === ',' && depth === 0) {
      selectors.push(current);
      current = '';
      continue;
    }
    if (character === '(') depth++;
    if (character === ')') depth--;
    current += character;
  }
  selectors.push(current);
  return selectors.map((selector) =>
    selector
      .replaceAll(/\s+/g, ' ')
      .replaceAll(/\(\s+/g, '(')
      .replaceAll(/\s+\)/g, ')')
      .trim(),
  );
}

/**
 * The width that the utilities of the stylesheet give the ToggleGroup of
 * `markup` when the at-rules `holding` hold. `appClasses` are classes that the
 * app writes, whose theme has the width `nav`. The rules load without their layer, because happy-dom drops each
 * rule in a @layer (#5256). The :is(.x > *) that Tailwind writes for the *: variant
 * loads as `.x > :where(*)`, of the same specificity (0,1,0), because happy-dom
 * matches no child in the first.
 */
async function toggleGroupWidth(
  markup: string,
  holding: string[],
  appClasses: string,
) {
  const css = await buildAppStylesheet(
    `@theme { --container-nav: 13rem; } @source inline("${appClasses}");`,
  );
  const window = new Window();
  try {
    const style = window.document.createElement('style');
    style.textContent = rulesOf(css)
      .filter(
        ({ blocks: [layer, ...conditions] }) =>
          (layer === '@layer theme' || layer === '@layer utilities') &&
          conditions.every((condition) => holding.includes(condition)),
      )
      .map(
        ({ selectors, declarations }) =>
          `${selectors.join()} { ${declarations.join(';')} }`,
      )
      .join('\n')
      .replaceAll(/(?<!:not\():is\((\S+ > )\*\)/g, '$1:where(*)');
    window.document.head.append(style);
    window.document.body.innerHTML = markup;
    const group = window.document.querySelector('[data-slot="toggle-group"]');
    assert.ok(group);
    return window.getComputedStyle(group).width;
  } finally {
    await window.happyDOM.close();
  }
}

/**
 * A document with `markup` inside an element of the direction `page`, and the
 * component rules and the utilities of the stylesheet. happy-dom drops each rule
 * in a @layer (#5256) and matches neither :dir() nor the rtl variant's
 * [dir="rtl"] *, so the rules load without their layer. The page or `markup` is
 * right to left, so the rtl variant always matches. Each element gets the dir it
 * inherits as an attribute, which stands for :dir(). The :not(:where()) of a patch
 * loads as :where(:not()), of the same specificity, because happy-dom counts each
 * :not() as a class. The :is(.x .y) that Tailwind writes for a group-*
 * variant loads as .x .y, of the same specificity, because happy-dom matches no
 * descendant in the first.
 */
async function openNested(page: string, markup: string) {
  const css = await buildAppStylesheet();
  const window = new Window();
  const style = window.document.createElement('style');
  style.textContent = rulesOf(css.replaceAll(/['"]/g, ''))
    .filter(({ blocks }) =>
      ['@layer components', '@layer utilities'].includes(blocks.join()),
    )
    .map(
      ({ selectors, declarations }) =>
        `${selectors.join()} { ${declarations.join(';')} }`,
    )
    .join('\n')
    .replaceAll(':where(:dir(rtl), [dir=rtl], [dir=rtl] *)', '')
    .replaceAll(':not(:where(:dir(ltr)))', ':where(:not([dir=ltr]))')
    .replaceAll(/^:is\((:where\(\S+\)\[\S+\] \S+)\) \{/gm, '$1 {');
  window.document.head.append(style);
  window.document.body.innerHTML = `<div dir="${page}">${markup}</div>`;
  for (const element of window.document.querySelectorAll('[dir] :not([dir])')) {
    const inherited = element.closest('[dir]');
    assert.ok(inherited);
    element.setAttribute('dir', inherited.matches('[dir=ltr]') ? 'ltr' : 'rtl');
  }
  return window;
}

/**
 * A document with `markup`, the theme and the utilities of the stylesheet, for a
 * person with the motion preference `motion`. The rules load without their
 * layer, because happy-dom drops each rule in a @layer (#5256).
 */
async function openWithMotion(
  motion: 'no-preference' | 'reduce',
  markup: string,
  appRules: string,
) {
  const css = await buildAppStylesheet(appRules);
  const window = new Window({
    settings: { device: { prefersReducedMotion: motion } },
  });
  const style = window.document.createElement('style');
  style.textContent = rulesOf(css)
    .filter(({ blocks }) =>
      ['@layer theme', '@layer utilities'].includes(blocks[0] ?? ''),
    )
    .map(({ selectors, declarations, blocks }) =>
      blocks
        .slice(1)
        .reduceRight(
          (rule, block) => `${block} { ${rule} }`,
          `${selectors.join()} { ${declarations.join(';')} }`,
        ),
    )
    .join('\n');
  window.document.head.append(style);
  window.document.body.innerHTML = markup;
  return window;
}

describe('the stylesheet of @zukhruf/shadcn', () => {
  test('an app that imports it gets the classes of the components, colored by variables it can override', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.match(
      css,
      /\.bg-primary\s*\{\s*background-color:\s*var\(--(?:color-)?primary\);?\s*\}/,
      'Button uses bg-primary, so the app needs that rule from the package classes',
    );
    assert.match(
      css,
      /:root\s*\{[^}]*--primary:/,
      'The package must define --primary, which an app overrides to theme the components',
    );
  });

  test('it keeps the pointer cursor on buttons and the height cap on dialogs, both in layers that app utilities override', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /button:not\(:disabled\),\s*\[role=['"]?button['"]?\]:not\(:disabled\)\s*\{\s*cursor:\s*pointer;?\s*\}/,
      ),
      'base',
    );
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?dialog-content['"]?\]\s*\{\s*max-height:\s*calc\(100dvh - 2rem\);\s*overflow-y:\s*auto;?\s*\}/,
      ),
      'components',
    );
  });

  test('a dark: utility of the components applies under a .dark ancestor, not under the dark color scheme of the system', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.match(
      css,
      /\.dark\\:bg-input\\\/30:is\(\.dark \*\)\s*\{\s*background-color:\s*var\(--input\);?/,
      'Input uses dark:bg-input/30, which must apply inside an element with the .dark class',
    );
    assert.doesNotMatch(
      css,
      /prefers-color-scheme/,
      'Tailwind keys dark: on prefers-color-scheme by default; the .dark class must replace that',
    );
  });

  test('the components place their ends by logical side, so a right-to-left page mirrors them', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.match(
      css,
      /\.pe-8\s*\{\s*padding-inline-end:\s*calc\(var\(--spacing\) \* 8\);?\s*\}/,
      'The native select pads the end that holds its chevron with pe-8, written by the RTL mode of the shadcn CLI',
    );
    assert.match(
      css,
      /\.end-2\\\.5\s*\{\s*inset-inline-end:\s*calc\(var\(--spacing\) \* 2\.5\);?\s*\}/,
      'The chevron of the native select sits at end-2.5, not at right-2.5',
    );
    assert.doesNotMatch(
      css,
      /\.right-2\\\.5\s*\{/,
      'A component with right-2.5 would keep its chevron on the right in Arabic',
    );
  });

  test('a left or right drawer scales from the edge it sits on, by the logical origin classes that the shadcn CLI writes', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.match(
      css,
      /\.data-\\\[swipe-direction\\=left\\\]\\:origin-start\[data-swipe-direction=['"]?left['"]?\]\s*\{\s*transform-origin:\s*left;\s*&:where\(:dir\(rtl\)[^{]*\{\s*transform-origin:\s*right;?\s*\}/,
      'Tailwind has no origin-start, so without the utility of the package a left drawer scales from its center',
    );
    assert.match(
      css,
      /\.data-\\\[swipe-direction\\=right\\\]\\:origin-end\[data-swipe-direction=['"]?right['"]?\]\s*\{\s*transform-origin:\s*right;\s*&:where\(:dir\(rtl\)[^{]*\{\s*transform-origin:\s*left;?\s*\}/,
      'Tailwind has no origin-end, so without the utility of the package a right drawer scales from its center',
    );
  });

  test('a disabled button that stays focusable looks disabled, in a layer that app utilities override', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\.group\\\/button\[data-disabled\]\s*\{\s*pointer-events:\s*none;\s*opacity:\s*0?\.5;?\s*\}/,
      ),
      'components',
      'Base UI writes data-disabled and no disabled attribute for focusableWhenDisabled, so the disabled: classes of the button do not apply',
    );
  });

  test('a menu shortcut takes its direction from its own text, in a layer that app utilities override', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?dropdown-menu-shortcut['"]?\]\s*\{\s*unicode-bidi:\s*plaintext;?\s*\}/,
      ),
      'components',
      'direction: ltr would turn its ms-auto into a left margin in Arabic and move the shortcut next to the label',
    );
  });

  test('a select popup pads its inline sides by the 1px border of its trigger, in a layer that app utilities override', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?select-content['"]?\]\s*\{\s*padding-inline:\s*1px;?\s*\}/,
      ),
      'components',
      'Without the 1px the item text starts 1px before the trigger text, and alignItemWithTrigger moves the popup 1px off the trigger',
    );
  });

  test('a horizontal tabs list with flex-wrap takes the height of its rows, in the layer of the utility it beats', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?tabs-list['"]?\]\[data-orientation=['"]?horizontal['"]?\]\.flex-wrap\s*\{\s*height:\s*auto;?\s*\}/,
      ),
      'utilities',
      'In an earlier layer the rule loses to group-data-horizontal/tabs:h-8, and the wrapped row overlaps what follows',
    );
  });

  test('a host sets the height of the controls with --control-height, with the 32px of nova as the fallback', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    const height =
      /\[data-slot=['"]?input['"]?\]\.h-8,\s*\[data-slot=['"]?input-group['"]?\]\.h-8:not\(\s*:has\(\s*>\s*textarea,\s*>\s*\[data-align=['"]?block-start['"]?\],\s*>\s*\[data-align=['"]?block-end['"]?\]\s*\)\s*\),\s*\[data-slot=['"]?select-trigger['"]?\]\[data-size=['"]?default['"]?\]\.data-\\\[size\\=default\\\]\\:h-8,\s*\.group\\\/button\.h-8:not\(\[data-size\]\)\s*\{\s*height:\s*var\(--control-height,\s*calc\(var\(--spacing\) \* 8\)\);?\s*\}/;
    assert.equal(
      layerOf(css, height),
      'utilities',
      'In an earlier layer the patch loses to the h-8 utility of the component',
    );
  });

  test('a textarea and the chips of a combobox take --control-height as their minimum height', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?textarea['"]?\]\.min-h-16\s*\{\s*min-height:\s*var\(--control-height,\s*calc\(var\(--spacing\) \* 16\)\);?\s*\}/,
      ),
      'utilities',
    );
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?combobox-chips['"]?\]\.min-h-8\s*\{\s*min-height:\s*var\(--control-height,\s*calc\(var\(--spacing\) \* 8\)\);?\s*\}/,
      ),
      'utilities',
    );
  });

  test('a small button takes --control-height-sm, and a button of an input group keeps its own size', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\.group\\\/button\.h-7:not\(\[data-size\]\)\s*\{\s*height:\s*var\(--control-height-sm,\s*calc\(var\(--spacing\) \* 7\)\);?\s*\}/,
      ),
      'utilities',
      'InputGroupButton writes data-size; without :not([data-size]) its buttons would grow to the control height',
    );
  });

  test('a host sets the background of the controls with --control-background, transparent by default and left to the disabled state', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?input['"]?\]\.bg-transparent:not\(:disabled\),\s*\[data-slot=['"]?textarea['"]?\]\.bg-transparent:not\(:disabled\),\s*\[data-slot=['"]?select-trigger['"]?\]\.bg-transparent,\s*\[data-slot=['"]?combobox-chips['"]?\]\.bg-transparent\s*\{\s*background-color:\s*var\(--control-background,\s*transparent\);?\s*\}/,
      ),
      'utilities',
    );
    assert.equal(
      layerOf(
        css,
        /:where\(\[data-slot=['"]?input-group['"]?\]\)\s*\{\s*background-color:\s*var\(--control-background,\s*transparent\);?\s*\}/,
      ),
      'utilities',
      'With any specificity the patch would win over the bg-input/30 of the command input and the has-disabled background',
    );
  });

  test('in dark mode --control-background falls back to the input/30 of nova, and a disabled or hovered control keeps its nova background', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?input['"]?\]\.dark\\:bg-input\\\/30:not\(:disabled\):is\(\.dark, \.dark \*\),\s*\[data-slot=['"]?textarea['"]?\]\.dark\\:bg-input\\\/30:not\(:disabled\):is\(\.dark, \.dark \*\),\s*\[data-slot=['"]?select-trigger['"]?\]\.dark\\:bg-input\\\/30:not\(:hover\):is\(\s*\.dark, \.dark \*\s*\),\s*\[data-slot=['"]?combobox-chips['"]?\]\.dark\\:bg-input\\\/30:is\(\.dark, \.dark \*\),\s*\[data-slot=['"]?input-group['"]?\]\.dark\\:bg-input\\\/30:not\(:has\(:disabled\)\):not\(\s*\[data-slot=['"]?command-input-wrapper['"]?\] > \*\s*\):is\(\.dark, \.dark \*\)\s*\{[^}]*color-mix\(in oklab, var\(--input\) 30%, transparent\)/,
      ),
      'utilities',
    );
  });

  test('the trigger of a date picker, a PopoverTrigger rendered as an outline Button, takes --control-background, and a hovered or open trigger keeps its nova background', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?popover-trigger['"]?\]\.group\\\/button\.bg-background:not\(:hover\):not\(\s*\[aria-expanded=['"]?true['"]?\]\s*\)\s*\{\s*background-color:\s*var\(--control-background,\s*var\(--background\)\);?\s*\}/,
      ),
      'utilities',
      'In an earlier layer the patch loses to the bg-background utility of the outline Button',
    );
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?popover-trigger['"]?\]\.group\\\/button\.dark\\:bg-input\\\/30:not\(\s*:hover\s*\):not\(\[aria-expanded=['"]?true['"]?\]\):is\(\.dark, \.dark \*\)\s*\{[^}]*var\(\s*--control-background,\s*color-mix\(in oklab, var\(--input\) 30%, transparent\)/,
      ),
      'utilities',
      'Without :not(:hover) the patch would win over the dark:hover:bg-input/50 of the outline Button',
    );
  });

  test('on a touch screen, where no hover: class of nova applies, each patch that leaves out :hover has a twin without it, so a tapped control keeps its token', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      blocksAround(css, /\.hover\\:bg-muted:hover\s*\{/).at(-1),
      '@media (hover: hover)',
      'The touch twins mirror where Tailwind writes its hover variant',
    );
    const rules = rulesOf(css);
    const leavingOutHover = rules
      .filter(({ blocks }) => blocks.join() === '@layer utilities')
      .flatMap(({ selectors }) => selectors)
      .filter((selector) => selector.includes(':not(:hover)'));
    assert.ok(
      leavingOutHover.length > 0,
      'The patches of the SelectTrigger and the PopoverTrigger leave out :hover',
    );
    const twins = new Set(
      rules
        .filter(
          ({ blocks }) =>
            blocks.join() === '@layer utilities,@media (hover: none)',
        )
        .flatMap(({ selectors }) => selectors),
    );
    assert.deepEqual(
      leavingOutHover
        .map((selector) => selector.replaceAll(':not(:hover)', ''))
        .filter((twin) => !twins.has(twin)),
      [],
      'A touch screen keeps a tapped control in :hover while no hover: class applies, so each patch that leaves out :hover needs a twin without it in @media (hover: none) of @layer utilities',
    );
  });

  test('a host sets the colour of a field label with --field-label-foreground, which inherits by default and leaves an invalid field its destructive colour', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /:where\(\s*\[data-slot=['"]?field-label['"]?\]:not\(\s*\[data-slot=['"]?field['"]?\]\[data-invalid=['"]?true['"]?\] \*\s*\)\s*\)\s*\{\s*color:\s*var\(--field-label-foreground,\s*currentcolor\);?\s*\}/,
      ),
      'utilities',
      'nova gives a field label no colour class, so with any specificity the patch would win over a text-* class of the host',
    );
  });

  test('a host sets the size of a field label with --field-label-font-size, with the text-sm of nova as the fallback', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\[data-slot=['"]?field-label['"]?\]\.text-sm\s*\{\s*font-size:\s*var\(--field-label-font-size,\s*var\(--text-sm\)\);?\s*\}/,
      ),
      'utilities',
      'In an earlier layer the patch loses to the text-sm utility of the label',
    );
  });

  test('a ToggleGroup in a Field that stacks its children is as wide as its content, by a rule right behind the *:w-full of the Field', async () => {
    // Act
    const css = await buildAppStylesheet(
      '@theme { --container-nav: 13rem; } @source inline("*:w-1/2 *:w-nav *:w-[200px] *:max-w-40 **:w-40");',
    );

    // Assert
    const rules = rulesOf(css);
    const stretch = rules.findIndex(({ selectors }) =>
      selectors.includes(String.raw`:is(.\*\:w-full > *)`),
    );
    assert.deepEqual(rules[stretch + 1], {
      selectors: [
        String.raw`:where(.group\/field.\*\:w-full) > :where([data-slot='toggle-group'].w-fit):not(:is(.\*\:w-full-own > *))`,
      ],
      declarations: ['width: fit-content'],
      blocks: ['@layer utilities'],
    });
  });

  void test.each(
    [
      { width: 'fit-content' },
      { orientation: 'responsive', width: 'fit-content' },
      { orientation: 'responsive', wide: true, width: 'auto' },
      { orientation: 'horizontal', width: 'fit-content' },
      { own: 'max-w-xs', width: 'fit-content' },
      { own: 'w-full', width: '100%' },
      { own: 'w-full max-w-xs', width: '100%' },
      { own: 'w-40', width: '100%' },
      { own: 'w-[200px]', width: '100%' },
      { own: 'size-40', width: '100%' },
      { own: 'w-40!', width: 'calc(4px * 40)' },
      { own: 'md:w-full', width: '100%' },
      { own: 'md:w-40', width: 'calc(4px * 40)' },
      { own: 'md:w-[200px]', width: '200px' },
      { own: 'md:size-40', width: 'calc(4px * 40)' },
      { own: 'md:[width:200px]', width: '200px' },
      { field: '*:w-auto', width: 'auto' },
      { field: '*:w-40', width: 'calc(4px * 40)' },
      { field: '*:w-nav', width: '208px' },
      { field: 'md:*:w-80', width: 'calc(4px * 80)' },
      { field: '[&>*]:w-40', width: 'calc(4px * 40)' },
      { field: '*:data-[slot=toggle-group]:w-40', width: 'calc(4px * 40)' },
      { field: '[&>[data-slot=toggle-group]]:w-full', width: '100%' },
    ] as const,
    ({
      own = '',
      field = '',
      orientation = 'vertical' as const,
      wide = false,
      width,
    }) =>
      test(`a ToggleGroup with the classes "${own}" in a ${wide ? 'wide ' : ''}${orientation} Field with the classes "${field}" has the width ${width}`, async () => {
        // Arrange
        const { createElement: h } = await import('react');
        const { renderToStaticMarkup } = await import('react-dom/server');
        const kit = await import('@zukhruf/shadcn');
        const markup = renderToStaticMarkup(
          h(
            kit.Field,
            { orientation, className: field },
            h(kit.ToggleGroup, { className: own }),
          ),
        );

        // Act
        const computed = await toggleGroupWidth(
          markup,
          [
            '@media (width >= 48rem)',
            ...(wide ? ['@container field-group (width >= 28rem)'] : []),
          ],
          `${own} ${field}`,
        );

        // Assert
        assert.equal(computed.replace(' !important', ''), width);
      }),
  );

  test('the description of a destructive Alert takes the full --destructive, in the layer of the utility it beats', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\.group\\\/alert\.\\\*\\:data-\\\[slot\\=alert-description\\\]\\:text-destructive\\\/90\s*>\s*\[data-slot=['"]?alert-description['"]?\]\s*\{\s*color:\s*var\(--destructive\);?\s*\}/,
      ),
      'utilities',
      'In an earlier layer the patch loses to the text-destructive/90 of the Alert, whose contrast on the light card is under 4.5:1',
    );
  });

  void test.each(
    [
      {
        effect: 'a left Sheet slides in from the left',
        nova: String.raw`.rtl\:data-\[side\=left\]\:data-starting-style\:-translate-x-\[-2\.5rem\]:where(:dir(rtl), [dir=rtl], [dir=rtl] *)[data-side=left][data-starting-style]`,
        patch: String.raw`[data-side][data-side=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).rtl\:data-\[side\=left\]\:data-starting-style\:-translate-x-\[-2\.5rem\][data-starting-style]`,
        sets: '--tw-translate-x: -2.5rem',
      },
      {
        effect: 'a left Sheet slides out to the left',
        nova: String.raw`.rtl\:data-\[side\=left\]\:data-ending-style\:-translate-x-\[-2\.5rem\]:where(:dir(rtl), [dir=rtl], [dir=rtl] *)[data-side=left][data-ending-style]`,
        patch: String.raw`[data-side][data-side=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).rtl\:data-\[side\=left\]\:data-ending-style\:-translate-x-\[-2\.5rem\][data-ending-style]`,
        sets: '--tw-translate-x: -2.5rem',
      },
      {
        effect: 'a left Sheet has its edge line on the right',
        nova: String.raw`.data-\[side\=left\]\:border-e[data-side=left]`,
        patch: String.raw`[data-side][data-side=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[side\=left\]\:border-e`,
        sets: 'border-right-width: 1px; border-left-width: 0px',
      },
      {
        effect: 'a right Sheet slides in from the right',
        nova: String.raw`.rtl\:data-\[side\=right\]\:data-starting-style\:-translate-x-\[2\.5rem\]:where(:dir(rtl), [dir=rtl], [dir=rtl] *)[data-side=right][data-starting-style]`,
        patch: String.raw`[data-side][data-side=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).rtl\:data-\[side\=right\]\:data-starting-style\:-translate-x-\[2\.5rem\][data-starting-style]`,
        sets: '--tw-translate-x: 2.5rem',
      },
      {
        effect: 'a right Sheet slides out to the right',
        nova: String.raw`.rtl\:data-\[side\=right\]\:data-ending-style\:-translate-x-\[2\.5rem\]:where(:dir(rtl), [dir=rtl], [dir=rtl] *)[data-side=right][data-ending-style]`,
        patch: String.raw`[data-side][data-side=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).rtl\:data-\[side\=right\]\:data-ending-style\:-translate-x-\[2\.5rem\][data-ending-style]`,
        sets: '--tw-translate-x: 2.5rem',
      },
      {
        effect: 'a right Sheet has its edge line on the left',
        nova: String.raw`.data-\[side\=right\]\:border-s[data-side=right]`,
        patch: String.raw`[data-side][data-side=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[side\=right\]\:border-s`,
        sets: 'border-right-width: 0px; border-left-width: 1px',
      },
      {
        effect: 'a left Drawer sits on the left edge',
        nova: String.raw`.data-\[swipe-direction\=left\]\:start-0[data-swipe-direction=left]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=left\]\:start-0`,
        sets: 'right: auto; left: 0px',
      },
      {
        effect: 'a left Drawer scales from the left edge',
        nova: String.raw`.data-\[swipe-direction\=left\]\:origin-start[data-swipe-direction=left]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=left\]\:origin-start`,
        sets: 'transform-origin: 0',
      },
      {
        effect: 'a left Drawer rounds its right corners',
        nova: String.raw`.data-\[swipe-direction\=left\]\:rounded-e-xl[data-swipe-direction=left]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=left\]\:rounded-e-xl`,
        sets: 'border-top-left-radius: 0; border-bottom-left-radius: 0; border-top-right-radius: calc(var(--radius) * 1.4); border-bottom-right-radius: calc(var(--radius) * 1.4)',
      },
      {
        effect: 'a left Drawer has its edge line on the right',
        nova: String.raw`.data-\[swipe-direction\=left\]\:border-e[data-swipe-direction=left]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=left\]\:border-e`,
        sets: 'border-right-width: 1px; border-left-width: 0px',
      },
      {
        effect: 'a left Drawer bleeds past the left edge',
        nova: String.raw`.data-\[swipe-direction\=left\]\:after\:end-full[data-swipe-direction=left]::after`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=left]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=left\]\:after\:end-full::after`,
        sets: 'right: 100%; left: auto',
      },
      {
        effect: 'a right Drawer sits on the right edge',
        nova: String.raw`.data-\[swipe-direction\=right\]\:end-0[data-swipe-direction=right]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=right\]\:end-0`,
        sets: 'right: 0px; left: auto',
      },
      {
        effect: 'a right Drawer scales from the right edge',
        nova: String.raw`.data-\[swipe-direction\=right\]\:origin-end[data-swipe-direction=right]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=right\]\:origin-end`,
        sets: 'transform-origin: 100%',
      },
      {
        effect: 'a right Drawer rounds its left corners',
        nova: String.raw`.data-\[swipe-direction\=right\]\:rounded-s-xl[data-swipe-direction=right]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=right\]\:rounded-s-xl`,
        sets: 'border-top-left-radius: calc(var(--radius) * 1.4); border-bottom-left-radius: calc(var(--radius) * 1.4); border-top-right-radius: 0; border-bottom-right-radius: 0',
      },
      {
        effect: 'a right Drawer has its edge line on the left',
        nova: String.raw`.data-\[swipe-direction\=right\]\:border-s[data-swipe-direction=right]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=right\]\:border-s`,
        sets: 'border-right-width: 0px; border-left-width: 1px',
      },
      {
        effect: 'a right Drawer bleeds past the right edge',
        nova: String.raw`.data-\[swipe-direction\=right\]\:after\:start-full[data-swipe-direction=right]::after`,
        patch: String.raw`.group\/drawer-popup[data-swipe-direction=right]:where(:dir(rtl), [dir=rtl], [dir=rtl] *).data-\[swipe-direction\=right\]\:after\:start-full::after`,
        sets: 'right: auto; left: 100%',
      },
      {
        effect: 'a side Drawer keeps its swipe handle on the inner edge',
        nova: String.raw`.data-\[swipe-axis\=x\]\:flex-row[data-swipe-axis=x]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-axis=x]:where(:dir(rtl), [dir=rtl], [dir=rtl] *):not(:where(:dir(ltr))).data-\[swipe-axis\=x\]\:flex-row`,
        sets: 'flex-direction: row-reverse',
      },
      {
        effect:
          'the swipe handle of a side Drawer draws its bar beside the content',
        nova: String.raw`.data-\[swipe-axis\=x\]\:flex-row[data-swipe-axis=x]`,
        patch: String.raw`.group\/drawer-popup[data-swipe-axis=x]:where(:dir(rtl), [dir=rtl], [dir=rtl] *):not(:where(:dir(ltr))) [data-slot=drawer-swipe-handle]`,
        sets: 'flex-direction: row-reverse',
      },
    ],
    ({ effect, nova, patch, sets }) =>
      test(`on a right-to-left page ${effect}, in the layer of the utility it beats`, async () => {
        // Act
        const css = await buildAppStylesheet();

        // Assert
        const rules = rulesOf(css.replaceAll(/['"]/g, ''));
        const patches = rules.filter(({ selectors }) =>
          selectors.includes(patch),
        );
        assert.deepEqual(
          patches.map(({ blocks }) => blocks),
          [['@layer utilities']],
          'In an earlier layer the patch loses to the class that the RTL mode of the shadcn CLI wrote',
        );
        assert.partialDeepStrictEqual(
          new Set(patches.flatMap(({ declarations }) => declarations)),
          new Set(sets.split('; ')),
        );
        assert.ok(
          rules.some(({ selectors }) => selectors.includes(nova)),
          `The kit no longer has ${nova}, which the patch is keyed on`,
        );
      }),
  );

  void test.each(
    [
      { page: 'rtl', own: 'ltr', side: 'left', slide: '-2.5rem' },
      { page: 'rtl', own: 'ltr', side: 'right', slide: '2.5rem' },
      { page: 'ltr', own: 'rtl', side: 'left', slide: '-2.5rem' },
      { page: 'ltr', own: 'rtl', side: 'right', slide: '2.5rem' },
    ],
    ({ page, own, side, slide }) =>
      test(`a ${side} Sheet with dir="${own}" on a dir="${page}" page slides from the ${side}`, async () => {
        // Arrange
        const window = await openNested(
          page,
          `<div dir="${own}" data-side="${side}" data-ending-style class="data-[side=left]:data-ending-style:translate-x-[-2.5rem] rtl:data-[side=left]:data-ending-style:-translate-x-[-2.5rem] data-[side=right]:data-ending-style:translate-x-[2.5rem] rtl:data-[side=right]:data-ending-style:-translate-x-[2.5rem]"></div>`,
        );
        try {
          const sheet = window.document.querySelector('[data-side]');
          assert.ok(sheet);

          // Act
          const style = window.getComputedStyle(sheet);

          // Assert
          assert.equal(style.getPropertyValue('--tw-translate-x'), slide);
        } finally {
          await window.happyDOM.close();
        }
      }),
  );

  void test.each(
    [
      { page: 'rtl', own: 'ltr', side: 'left', row: 'row', bar: '' },
      { page: 'rtl', own: 'ltr', side: 'right', row: 'row', bar: '' },
      {
        page: 'ltr',
        own: 'rtl',
        side: 'left',
        row: 'row-reverse',
        bar: 'row-reverse',
      },
      {
        page: 'ltr',
        own: 'rtl',
        side: 'right',
        row: 'row-reverse',
        bar: 'row-reverse',
      },
    ],
    ({ page, own, side, row, bar }) =>
      test(`a ${side} Drawer with dir="${own}" on a dir="${page}" page sits on the ${side} edge with its swipe handle on the inner edge`, async () => {
        // Arrange
        const window = await openNested(
          page,
          `<div dir="${own}" data-swipe-axis="x" data-swipe-direction="${side}" class="group/drawer-popup data-[swipe-axis=x]:flex-row data-[swipe-direction=left]:start-0 data-[swipe-direction=right]:end-0"><div data-slot="drawer-swipe-handle"></div></div>`,
        );
        try {
          const drawer = window.document.querySelector('[data-swipe-axis]');
          const handle = window.document.querySelector('[data-slot]');
          assert.ok(drawer);
          assert.ok(handle);

          // Act
          const popup = window.getComputedStyle(drawer);
          const grip = window.getComputedStyle(handle);

          // Assert
          assert.deepEqual(
            {
              place: popup.getPropertyValue(side),
              row: popup.flexDirection,
              bar: grip.flexDirection,
            },
            { place: '0px', row, bar },
          );
        } finally {
          await window.happyDOM.close();
        }
      }),
  );

  test('on a right-to-left page a closed Trace row turns its chevron around, in a layer that app utilities override', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      layerOf(
        css,
        /\.group-aria-expanded\\\/trace-collapsible-trigger\\:rotate-90:where\(:dir\(rtl\), \[dir=['"]?rtl['"]?\], \[dir=['"]?rtl['"]?\] \*\):not\(:where\(:dir\(ltr\)\)\)\s*\{\s*rotate:\s*180deg;?\s*\}/,
      ),
      'components',
    );
  });

  void test.each(
    [
      {
        row: 'a closed Trace row',
        trace: { defaultOpen: false },
        points: 'left',
        turn: '180deg',
      },
      {
        row: 'an open Trace row',
        trace: { defaultOpen: true },
        points: 'down',
        turn: '90deg',
      },
      {
        row: 'a closed Trace row with dir="ltr"',
        trace: { defaultOpen: false, dir: 'ltr' },
        points: 'right',
        turn: '',
      },
    ],
    ({ row, trace, points, turn }) =>
      test(`on a right-to-left page the chevron of ${row} points ${points}`, async () => {
        // Arrange
        const { createElement: h } = await import('react');
        const { renderToStaticMarkup } = await import('react-dom/server');
        const kit = await import('@zukhruf/shadcn');
        const window = await openNested(
          'rtl',
          renderToStaticMarkup(
            h(kit.TraceCollapsible, trace, h(kit.TraceCollapsibleTrigger)),
          ),
        );
        try {
          const chevron = window.document.querySelector('svg');
          const icon = window.document.querySelector('[data-slot=trace-icon]');
          assert.ok(chevron);
          assert.ok(icon);

          // Act
          const turns = [icon, chevron].map((element) =>
            window.getComputedStyle(element).getPropertyValue('rotate'),
          );

          // Assert
          assert.deepEqual(
            turns,
            [turn, ''],
            'The chevron is drawn to the right, and a turn of its own would add to the turn of the icon',
          );
        } finally {
          await window.happyDOM.close();
        }
      }),
  );

  test('for people who ask for reduced motion a loading icon pulses, in the layer of the utility it beats', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.deepEqual(
      blocksAround(
        css,
        /\[data-slot=['"]?spinner['"]?\]\.animate-spin:not\(\s*\[class\*=['"]motion-reduce:animate-['"]\]\s*\),\s*\[data-slot=['"]?toast-icon['"]?\]\s*>\s*\.animate-spin\s*\{\s*animation:\s*var\(--animate-pulse\);?\s*\}/,
      ),
      ['@layer utilities', '@media (prefers-reduced-motion: reduce)'],
      'In an earlier layer the patch loses to the animate-spin of the icon',
    );
  });

  void test.each(
    [
      {
        icon: 'the Spinner',
        motion: 'reduce',
        animation: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
      },
      {
        icon: 'the icon of a loading toast',
        motion: 'reduce',
        animation: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
      },
      {
        icon: 'the Spinner',
        motion: 'no-preference',
        animation: 'spin 1s linear infinite',
      },
      {
        icon: 'the icon of a loading toast',
        motion: 'no-preference',
        animation: 'spin 1s linear infinite',
      },
      {
        icon: 'a Spinner with an animation class of the app',
        motion: 'reduce',
        animation: 'spin 3s linear infinite',
      },
      {
        icon: 'a Spinner with motion-reduce:animate-none',
        motion: 'reduce',
        animation: 'none',
      },
      {
        icon: 'a Spinner with motion-reduce:animate-spin',
        motion: 'reduce',
        animation: 'spin 1s linear infinite',
      },
      {
        icon: 'an icon of the app',
        motion: 'reduce',
        animation: 'spin 1s linear infinite',
      },
    ] as const,
    ({ icon, motion, animation }) =>
      test(`with prefers-reduced-motion: ${motion}, ${icon} has the animation ${animation}`, async () => {
        // Arrange
        const { createElement: h } = await import('react');
        const { renderToStaticMarkup } = await import('react-dom/server');
        const kit = await import('@zukhruf/shadcn');
        const ownAnimation = 'animate-[spin_3s_linear_infinite]';
        const icons = {
          'the Spinner': h(kit.Spinner),
          'a Spinner with an animation class of the app': h(kit.Spinner, {
            className: ownAnimation,
          }),
          'a Spinner with motion-reduce:animate-none': h(kit.Spinner, {
            className: 'motion-reduce:animate-none',
          }),
          'a Spinner with motion-reduce:animate-spin': h(kit.Spinner, {
            className: 'motion-reduce:animate-spin',
          }),
          'the icon of a loading toast': h(kit.ToastIcon, { type: 'loading' }),
          'an icon of the app': h('svg', { className: 'animate-spin' }),
        };
        const window = await openWithMotion(
          motion,
          renderToStaticMarkup(icons[icon]),
          `@source inline("${ownAnimation} motion-reduce:{animate-none,animate-spin}");`,
        );
        try {
          const svg = window.document.querySelector('svg');
          assert.ok(svg);

          // Act
          const style = window.getComputedStyle(svg);

          // Assert
          assert.equal(style.animation, animation);
        } finally {
          await window.happyDOM.close();
        }
      }),
  );

  test('each component still has the nova class that its patch is keyed on, so a sync that drops one fails here', async () => {
    // Arrange
    const { createElement: h } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const kit = await import('@zukhruf/shadcn');
    const classesOf = (markup: string, slot: string) => {
      const element = new RegExp(`<[^>]*data-slot="${slot}"[^>]*>`).exec(
        markup,
      );
      assert.ok(element, `${slot} must render`);
      const classes = /class="([^"]*)"/.exec(element[0])?.[1] ?? '';
      return new Set(classes.replaceAll('&gt;', '>').split(' '));
    };
    const anchors = [
      [h(kit.Input), 'input', ['h-8', 'bg-transparent', 'dark:bg-input/30']],
      [
        h(kit.Textarea),
        'textarea',
        ['min-h-16', 'bg-transparent', 'dark:bg-input/30'],
      ],
      [
        h(kit.Select, null, h(kit.SelectTrigger, null, h(kit.SelectValue))),
        'select-trigger',
        ['data-[size=default]:h-8', 'bg-transparent', 'dark:bg-input/30'],
      ],
      [
        h(kit.InputGroup, null, h(kit.InputGroupInput)),
        'input-group',
        ['h-8', 'has-[>textarea]:h-auto', 'dark:bg-input/30'],
      ],
      [
        h(kit.Combobox, null, h(kit.ComboboxChips)),
        'combobox-chips',
        ['min-h-8', 'bg-transparent', 'dark:bg-input/30'],
      ],
      [h(kit.Button), 'button', ['group/button', 'h-8']],
      [h(kit.Button, { size: 'sm' }), 'button', ['group/button', 'h-7']],
      [
        h(
          kit.Popover,
          null,
          h(kit.PopoverTrigger, {
            render: h(kit.Button, { variant: 'outline' }),
          }),
        ),
        'popover-trigger',
        ['group/button', 'h-8', 'bg-background', 'dark:bg-input/30'],
      ],
      [h(kit.FieldLabel), 'field-label', ['text-sm']],
      [h(kit.FieldTitle), 'field-label', ['text-sm']],
      [h(kit.Field), 'field', ['group/field', '*:w-full']],
      [
        h(kit.Field, { orientation: 'responsive' }),
        'field',
        ['group/field', '*:w-full'],
      ],
      [h(kit.ToggleGroup), 'toggle-group', ['w-fit']],
      [
        h(kit.Alert, { variant: 'destructive' }),
        'alert',
        ['group/alert', '*:data-[slot=alert-description]:text-destructive/90'],
      ],
      [h(kit.Spinner), 'spinner', ['animate-spin']],
    ] as const;

    // Act
    const missing: string[] = [];
    for (const [element, slot, classes] of anchors) {
      const rendered = classesOf(renderToStaticMarkup(element), slot);
      for (const name of classes) {
        if (!rendered.has(name)) missing.push(`${slot} has no class ${name}`);
      }
    }

    // Assert
    assert.deepEqual(missing, []);
  });

  // happy-dom (20.14.5 and 21.0.4) drops each rule in a @layer block from
  // getComputedStyle (https://github.com/capricorn86/happy-dom/issues/2284), so
  // these tests check the cascade inputs: the layer and the order of each rule.
  test('a host theme in @layer base that loads after the stylesheet wins over the default theme', async () => {
    // Arrange: OpenAI's ChatGPT tokens are a host theme of this kind
    // (@openai/mcp-extensions/styles.css).
    const hostTheme = '@layer base { :root { --background: #123456; } }';

    // Act
    const css = await buildAppStylesheet(hostTheme);

    // Assert
    const defaultTheme = /:root\s*\{[^}]*--background:/;
    const host = /:root\s*\{\s*--background:\s*#123456;?\s*\}/;
    assert.equal(
      layerOf(css, defaultTheme),
      'base',
      'A default outside of a layer wins over each rule in a layer, so the host theme would lose',
    );
    assert.equal(layerOf(css, host), 'base');
    assert.ok(
      css.search(defaultTheme) < css.search(host),
      'In one layer, the later rule wins, so the default must come before the host theme',
    );
  });

  test(
    'a document that loads the stylesheet with a host theme in @layer base computes the host background',
    {
      todo: '#5256 happy-dom drops rules inside @layer from getComputedStyle: https://github.com/capricorn86/happy-dom/issues/2284',
    },
    async () => {
      // Arrange
      const css = await buildAppStylesheet(
        '@layer base { :root { --background: #123456; } }',
      );
      const window = new Window();
      try {
        const style = window.document.createElement('style');
        style.textContent = css;
        window.document.head.append(style);

        // Act
        const background = window
          .getComputedStyle(window.document.documentElement)
          .getPropertyValue('--background')
          .trim();

        // Assert
        assert.equal(background, '#123456');
      } finally {
        await window.happyDOM.close();
      }
    },
  );

  test('the .dark defaults follow the :root defaults in the same layer, so the .dark class switches the theme', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    const light = /:root\s*\{[^}]*--background:/;
    const dark = /\.dark\s*\{[^}]*--background:/;
    assert.equal(layerOf(css, light), 'base');
    assert.equal(layerOf(css, dark), 'base');
    assert.ok(
      css.search(light) < css.search(dark),
      ':root and .dark have the same specificity, so .dark must come later to win',
    );
  });
});
