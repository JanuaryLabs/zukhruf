import { selectorRule } from '../authoring/selector-rule.ts';

/**
 * `@opentelemetry/api` is the one shared copy in which the OpenTelemetry SDK
 * and each library meet, and semver chooses it. An `overrides` entry, for the
 * whole install or below one package, forces a version that their ranges may
 * not allow, so it blocks the next SDK line or puts a second copy beside it.
 */
export default selectorRule({
  description:
    'Disallow an entry for @opentelemetry/api in the overrides of a package.json, at the top or below another package',
  selectors: [
    "JSONProperty[key.value='overrides'] JSONProperty[key.value='@opentelemetry/api']",
  ],
  message:
    'overrides forces the version of @opentelemetry/api, the one copy that the OpenTelemetry SDK and each library share. It blocks the next SDK line or puts a second copy beside it. Remove the entry and give the dependency a caret range, such as ^1.9.1.',
});
