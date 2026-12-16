# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## In two places

A third place is the time to move a scene into `src/testing` (backlog #4085).

**The edges of one scene (test data).**

- Places: `src/lib/layouts/graph/layout-scenarios.test.ts` and `src/lib/renderers/svg/diagram-svg.test.ts`.
- Same: the list of edges from `argocd` to the observability bus.

**The scene with each node kind (test data).**

- Places: `src/lib/renderers/markup-precision.test.ts` and `src/lib/renderers/paint-contract.test.ts`.
- Same: the boxes, the junction and the arrows of the scene.
- Differs: the first group. Its label has two lines in `src/lib/renderers/markup-precision.test.ts`.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                    | Source                                                | What changed                                                              |
| ----------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------- |
| `viewBoxOf` and `union` in `src/lib/layouts/graph/layout.ts`            | The same in `src/lib/layouts/graph/measure.ts`        | Nothing in the copied lines; the code around them differs.                |
| `union`, `inset` and `intersection` in `src/lib/layouts/graph/route.ts` | The same in `src/lib/layouts/graph/measure.ts`        | Nothing in the helpers or the copied lines; the code around them differs. |
| `GraphHTML` and `GraphSVG` in `src/lib/renderers/svg/graph-svg.tsx`     | The same in `src/lib/renderers/html/graph-html.tsx`   | Nothing in the copied lines; the code around them differs.                |
| `SpecialNode` and `NodeRect` in `src/lib/renderers/svg/graph-svg.tsx`   | The same in `src/lib/renderers/shared/node-parts.tsx` | Nothing in the copied lines; the code around them differs.                |
