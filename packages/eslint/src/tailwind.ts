import { fileURLToPath } from 'node:url';

import type { Linter } from 'eslint';
import betterTailwindcss from 'eslint-plugin-better-tailwindcss';

import { enable } from './concept.ts';
import { SOURCE } from './files.ts';
import zukhruf from './plugin.ts';
import { tailwindRules } from './tailwind/rules.ts';

/**
 * The Tailwind rules. better-tailwindcss reads Tailwind's design system, so
 * the config names Tailwind's own theme, resolved from here to the host's
 * tailwindcss. A host with its own theme sets the plugin's setting in a later
 * config object, which replaces this one.
 */
const tailwind: Linter.Config[] = [
  {
    name: 'zukhruf/tailwind/plugins',
    plugins: { zukhruf, 'better-tailwindcss': betterTailwindcss },
    settings: {
      'better-tailwindcss': {
        entryPoint: fileURLToPath(import.meta.resolve('tailwindcss/theme.css')),
      },
    },
  },
  {
    name: 'zukhruf/tailwind',
    files: SOURCE,
    rules: {
      ...enable(tailwindRules),
      // Left and right become start and end, so an Arabic layout mirrors.
      'better-tailwindcss/enforce-logical-properties': [
        'error',
        {
          ignore: [
            // The block axis and sizing have no right-to-left counterpart.
            String.raw`^(.*:)?!?-?(pt|pb|mt|mb|top|bottom|scroll-[mp][tb]|border-[tb]|h|w|min-h|min-w|max-h|max-w|size)(-.*)?!?$`,
            // A variant keyed to a physical side styles that side.
            '(^|:)(rtl|ltr):',
            String.raw`side=(left|right)\]`,
            String.raw`swipe-direction=(left|right)\]`,
          ],
        },
      ],
      'better-tailwindcss/no-deprecated-classes': 'error',
    },
  },
];

export default tailwind;
