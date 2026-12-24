import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';

const appStylesheet = new URL('testing/app.css', import.meta.url);
const appDirectory = fileURLToPath(new URL('.', appStylesheet));

/**
 * Builds the app stylesheet of src/testing/app.css the way the Tailwind Vite
 * plugin does: compile with the `url()`s of imported stylesheets rewritten,
 * scan the sources that the stylesheets register, then build from what the
 * scan found. `source(none)` turns off the automatic scan, so only the
 * `@source` of the package's own stylesheet can find its classes.
 */
async function buildAppStylesheet() {
  const compiler = await compile(readFileSync(appStylesheet, 'utf8'), {
    base: appDirectory,
    shouldRewriteUrls: true,
    onDependency() {},
  });
  const candidates = new Scanner({ sources: compiler.sources }).scan();
  return compiler.build(candidates);
}

describe('the stylesheet of @zukhruf/diagram', () => {
  test('an app that imports it gets the --dgm-* theme variables and the classes that read them', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.equal(
      import.meta.resolve('@zukhruf/diagram/styles.css'),
      new URL('../styles.css', import.meta.url).href,
      'An app imports by package name the stylesheet that app.css imports by path',
    );
    assert.match(
      css,
      /\.\\\[--dgm-bg\\:\\#ffffff\\\]\s*\{\s*--dgm-bg:\s*#ffffff;?\s*\}/,
      'The diagram frame sets --dgm-bg, so the app needs that rule from the package classes',
    );
    assert.match(
      css,
      /\.bg-dgm-bg\s*\{\s*background-color:\s*var\(--dgm-bg,\s*#000000\);?\s*\}/,
      'The diagram frame paints its background from --dgm-bg',
    );
    assert.match(
      css,
      /\.\\\[--dgm-dim\\:rgba\\\(15\\,23\\,42\\,0\\\.44\\\)\\\]\s*\{\s*--dgm-dim:\s*rgba\(15,\s*23,\s*42,\s*0\.44\);?\s*\}/,
      'The diagram frame sets --dgm-dim, so dim text has a color',
    );
    assert.match(
      css,
      /\.text-dgm-dim\s*\{\s*color:\s*var\(--dgm-dim,\s*rgba\(255,\s*255,\s*255,\s*0\.45\)\);?\s*\}/,
      'Dim diagram text reads --dgm-dim, which the package defines',
    );
  });

  test('an app that imports it gets the text shaping, the Geist families and the zoom that the html and svg outputs draw with', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    assert.match(
      css,
      /\.dgm-text-shaping\s*\{\s*font-kerning:\s*normal;\s*font-variant-ligatures:\s*none;?\s*\}/,
      'The glyph-width table measures with kerning on and ligatures off, so the outputs draw text that way',
    );
    assert.match(
      css,
      /\.font-dgm-sans\s*\{\s*font-family:\s*'Geist Sans',/,
      'The html text runs of the sans face draw in Geist Sans',
    );
    assert.match(
      css,
      /\.font-dgm-mono\s*\{\s*font-family:\s*'Geist Mono',/,
      'The html text runs of the mono face draw in Geist Mono',
    );
    assert.match(
      css,
      /\.dgm-zoom\s*\{\s*zoom:\s*var\(--dgm-zoom\);?\s*\}/,
      'The html output applies the viewport zoom from --dgm-zoom',
    );
  });

  test('an app that imports it gets the Geist Sans and Geist Mono faces that the diagram measures text with', async () => {
    // Act
    const css = await buildAppStylesheet();

    // Assert
    const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(
      ([, body = '']) => ({
        name: [
          /font-family:\s*'([^']+)'/.exec(body)?.[1],
          /font-weight:\s*(\d+)/.exec(body)?.[1],
        ].join(' '),
        woff2: /url\(([^)]+\.woff2)\)/.exec(body)?.[1],
      }),
    );
    assert.deepEqual(
      faces.map(({ name }) => name),
      [
        'Geist Sans 400',
        'Geist Sans 500',
        'Geist Sans 600',
        'Geist Sans 700',
        'Geist Mono 400',
        'Geist Mono 500',
        'Geist Mono 600',
        'Geist Mono 700',
      ],
      'Every face and weight in the glyph-width table needs its @font-face',
    );
    assert.deepEqual(
      faces.filter(
        ({ woff2 }) =>
          woff2 === undefined ||
          !existsSync(fileURLToPath(new URL(woff2, `file://${appDirectory}`))),
      ),
      [],
      'Each face needs a woff2 source that resolves to a file',
    );
  });
});
