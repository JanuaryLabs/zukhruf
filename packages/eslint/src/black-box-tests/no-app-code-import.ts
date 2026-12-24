import { scopedRule } from '../authoring/scoped-rule.ts';
import { selectorRule } from '../authoring/selector-rule.ts';
import { outsideHarness } from './harness.ts';

const RELATIVE = String.raw`[source.value=/^\.\.?([\/]|$)/]`;
// A `..` after the folder leaves it again, as in `../testing/../env.ts`.
const INTO_HARNESS = String.raw`[source.value=/[\/]testing[\/](?!(.*[\/])?\.\.([\/]|$))/]`;

export default scopedRule(
  selectorRule({
    description: "Disallow an import of the app's code in a black-box test",
    selectors: [
      'ImportDeclaration',
      'ExportNamedDeclaration',
      'ExportAllDeclaration',
      'ImportExpression',
    ].map((node) => `${node}${RELATIVE}:not(${INTO_HARNESS})`),
    message:
      "A black-box test uses the app only from outside, and this import takes the app's own code. Use the harness in testing/, and assert on what the app answers.",
  }),
  outsideHarness,
);
