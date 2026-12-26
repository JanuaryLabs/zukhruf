# @opentelemetry/api has a caret range and no override

Status: Accepted 2026-12-26 (backlog #9833).

Decision-makers: Ezz, on the ruling (2026-12-26: "force those hosts to not pin exact versions").

`@opentelemetry/api` is the one shared copy in which the OpenTelemetry SDK and each library meet, and semver chooses that copy. An exact pin or an `overrides` entry in a host blocks the next SDK line (`@opentelemetry/sdk-trace` 3.1.1 asks for `>=1.10.0 <1.11.0`), or puts a second copy beside the pinned one.

## Decision

`manifest/recommended` has two checks, both errors:

- **The range.** `package-json/restrict-dependency-ranges` of `eslint-plugin-package-json` asks for a caret range on `@opentelemetry/api` in `dependencies`, `devDependencies` and `optionalDependencies`. Its package pattern is a regular expression, so it is anchored: `@opentelemetry/api-logs` does not match.
- **The override.** `manifest/no-opentelemetry-api-override` reports an entry for `@opentelemetry/api` in `overrides`, at the top or below another package.

`peerDependencies` is not checked: a library names there the versions it works with, such as `>=1.9.0 <2`.

## Considered Options

- **Report the override with `no-restricted-syntax`.** The next config that sets that rule replaces every entry of it, so the preset gives each check a rule of its own.
- **A rule of our own for the range too.** `eslint-plugin-package-json` has one, and `manifest/recommended` already loads that plugin.
- **An autofix.** A change of the range or the override also needs an install. A migration of `@zukhruf/nx` opens the pins.

## Consequences

- A host that pins or overrides `@opentelemetry/api` gets an error when it installs the release. On 2026-12-26 a count over the committed files of Ezz's repos found 7 such places in 599 `package.json` files, of which 13 name the package.
- A config that sets `package-json/restrict-dependency-ranges` again replaces the options of the preset, so it must repeat this entry.
- The override rule compares the whole key, so it does not see a key with a version, such as `@opentelemetry/api@1`.

## Confirmation

`src/manifest/no-opentelemetry-api-override.test.ts` lints manifests with `manifest/recommended`: pins, ranges, peer ranges, other OpenTelemetry packages, and overrides at both levels.
