# Babel 8 waits for the React Compiler

The build of `@zukhruf/diagram` and `@zukhruf/ui` runs Babel only for `babel-plugin-react-compiler` ([ADR 0001](./0001-the-diagram-is-a-zukhruf-package.md)). `babel-plugin-react-compiler` 1.0.0 is its latest release, and it is built on the types of Babel 7.

A probe (#7725) compiled both packages with Babel 8.1.5 and the compiler 1.0.0. The build passed, but the compiler skipped every component that gives a default to a destructured prop, with no message: `DiagramFrame`, `DiagramPaperRect` and the component of `editable.tsx` came out without memoization.

## Decision

The root keeps `@babel/cli`, `@babel/core`, `@babel/plugin-transform-react-jsx` and `@babel/preset-typescript` at Babel 7 until a release of `babel-plugin-react-compiler` supports Babel 8 (Ezz, 2026-12-10, #7725).

## Consequences

- The bump to Babel 8 is blocked on the compiler, not on zukhruf.
- The source does not change to suit the compiler under Babel 8: prop defaults stay in the destructuring.
- Both packages build with `panicThreshold: 'all_errors'`, so a component the compiler cannot compile fails the build instead of shipping without memoization (#7725, Ezz 2026-12-10).
