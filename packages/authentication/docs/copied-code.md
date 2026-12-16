# Code copied in @zukhruf/authentication

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each place.

## In two places

**The cookies a browser sends back after a better-auth response (test).**

- Places: `cookiesOf` in `src/hono.test.ts` and `setCookies` in `src/better-auth.test.ts`.
- Same: the `name=value` part of each `Set-Cookie` header of a response, joined with `; `, as a browser sends them in its next `Cookie` header.
- Differs: `setCookies` takes `{ headers: Headers }`, because better-auth's `auth.api` calls with `returnHeaders` give no `Response`; its name has no `Of` suffix, which `zukhruf/no-of-suffix` warns about.
- Backlog: #8425 extracts it when a third place needs it.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                    | Source                    | What changed |
| --------------------------------------- | ------------------------- | ------------ |
| `hasTwoFactor` in `src/react-router.ts` | The same in `src/hono.ts` | Nothing.     |
