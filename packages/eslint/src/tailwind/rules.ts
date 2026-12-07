import noArbitraryZIndex from './no-arbitrary-z-index.ts';
import noHScreen from './no-h-screen.ts';
import noWillChange from './no-will-change.ts';

/**
 * The plugin registers these rules, and the `@zukhruf/eslint/tailwind` config
 * turns them on beside better-tailwindcss.
 */
export const tailwindRules = {
  'no-h-screen': noHScreen,
  'no-arbitrary-z-index': noArbitraryZIndex,
  'no-will-change': noWillChange,
};
