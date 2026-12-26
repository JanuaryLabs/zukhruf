import { describe, test } from 'node:test';

import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-region-comment.ts';

const region = [{ messageId: 'region' }];

describe('no-region-comment', () => {
  test('a sentence that starts with the word region is not a marker', () => {
    typescriptRuleTester().run('no-region-comment', rule, {
      valid: [
        { code: `// Region codes follow ISO 3166.\nload();` },
        { code: `// region codes follow ISO 3166.\nload();` },
        { code: `/* region codes follow ISO 3166. */\nload();` },
        { code: `/** The region of the account. */\nload();` },
        { code: `// The #region marker folds.\nload();` },
        { code: `// #regional offices\nload();` },
        { code: `//regional offices\nload();` },
        { code: `const marker = '// #region';` },
      ],
      invalid: [],
    });
  });

  test('each form of the marker is reported and removed with its line', () => {
    typescriptRuleTester().run('no-region-comment', rule, {
      valid: [],
      invalid: [
        {
          code: `load();\n// #region Helpers\nsave();\n// #endregion\n`,
          output: `load();\nsave();\n`,
          errors: [...region, ...region],
        },
        {
          code: `  //#region Helpers\nsave();`,
          output: `save();`,
          errors: region,
        },
        {
          code: `//region Helpers\nsave();`,
          output: `save();`,
          errors: region,
        },
        {
          code: `save();\n//endregion`,
          output: `save();\n`,
          errors: region,
        },
        {
          code: `load();\r\n/* #region Helpers */\r\nsave();`,
          output: `load();\r\nsave();`,
          errors: region,
        },
      ],
    });
  });

  test('a marker beside code goes and the code stays', () => {
    typescriptRuleTester().run('no-region-comment', rule, {
      valid: [],
      invalid: [
        {
          code: `save(); // #endregion\nload();`,
          output: `save();\nload();`,
          errors: region,
        },
        {
          code: `  /* #region Helpers */ save();`,
          output: `  save();`,
          errors: region,
        },
        {
          code: `const/* #region Helpers */a = 1;`,
          output: `const a = 1;`,
          errors: region,
        },
        {
          code: `const/* #region Helpers */ a = 1;`,
          output: `const a = 1;`,
          errors: region,
        },
      ],
    });
  });

  test('a block comment that says more under the marker is reported and stays', () => {
    typescriptRuleTester().run('no-region-comment', rule, {
      valid: [],
      invalid: [
        {
          code: `/* #region Helpers\n   They run before the first request. */\nsave();`,
          output: null,
          errors: region,
        },
      ],
    });
  });

  test('a marker in JSX goes with its braces', () => {
    typescriptRuleTester().run('no-region-comment', rule, {
      valid: [],
      invalid: [
        {
          code: `const a = (\n  <main>\n    {/* #region Header */}\n    <Header />\n  </main>\n);`,
          output: `const a = (\n  <main>\n    <Header />\n  </main>\n);`,
          errors: region,
          filename: 'page.tsx',
        },
        {
          code: `const a = (\n  <main>\n    {\n      // #region Header\n    }\n    <Header />\n  </main>\n);`,
          output: `const a = (\n  <main>\n    <Header />\n  </main>\n);`,
          errors: region,
          filename: 'page.tsx',
        },
        {
          code: `const a = <p>Total {/* #region Sum */}<Sum /></p>;`,
          output: `const a = <p>Total <Sum /></p>;`,
          errors: region,
          filename: 'page.tsx',
        },
        {
          code: `const a = <p>{/* #region Sum */ /* In euros. */}</p>;`,
          output: `const a = <p>{ /* In euros. */}</p>;`,
          errors: region,
          filename: 'page.tsx',
        },
      ],
    });
  });

  test('a marker in JSX stays when the page would show other text without it', () => {
    typescriptRuleTester().run('no-region-comment', rule, {
      valid: [],
      invalid: [
        {
          // "TotalSum" now, "Total Sum" without the braces.
          code: `const a = (\n  <p>\n    Total\n    {/* #region Sum */}\n    Sum\n  </p>\n);`,
          output: null,
          errors: region,
          filename: 'page.tsx',
        },
        {
          // The space after <b> is text now, and is dropped without the braces.
          code: `const a = (\n  <p>\n    <b /> {/* #region Sum */}\n    <i />\n  </p>\n);`,
          output: null,
          errors: region,
          filename: 'page.tsx',
        },
      ],
    });
  });
});
