# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Secret shapes copied from LiteLLM

**`secretShapes`: the shapes of a secret that `redactSecrets` and `report` replace.**

- Source: `_build_secret_patterns` of LiteLLM, `litellm/litellm_core_utils/secret_redaction.py:23-94`, read on 2026-12-24 at commit 554af959. It is Python, so there is nothing to import.
- Copy: `src/index.ts` ([ADR 0006](./adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md)). It was in `src/calls/model-call-error.ts` of `@zukhruf/model-middleware` until #11324.
- Same: the shapes, not the text of the patterns: a value after an `api key` label, a key in a URL query, a `Bearer` token, the prefixes `sk-`, `AIza` and `dapi`, a Google `ya29.` token, an AWS access key id (`AKIA`, `ASIA`) and a JWT.
- Differs: the copy leaves out the labels for passwords, databases and private keys. It adds the prefixes of other providers, with 16 or more characters after each prefix. It keeps the label before a value, where LiteLLM replaces both, and it writes `[redacted]`, not `REDACTED`. It also finds a secret right after a colour code, an escaped control character or a percent code. Both join the shapes in one pattern, but LiteLLM ignores case in every shape and the copy only in the three that start at a label.
- Rule: a new shape or a fix in LiteLLM for a key that a provider's message can hold goes into the copy.
