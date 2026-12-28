/** The heads of the two stages that started from the Node image, as node-app 0.8.851 wrote them. */
export const manifestsBefore = '\n\nFROM node:lts-alpine AS manifests\n';
export const runtimeBefore = '\nFROM node:lts-alpine AS runtime\n';

/** The health check, which only the stage `runtime` had. */
export const healthcheckBefore = `# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
`;

/** The stage `base` as this migration writes it. stop-backends-with-shutdown then moves its check. */
export const baseStage = `# The image and the stage of a laptop both start here, so both have the check.
FROM node:lts-alpine AS base
${healthcheckBefore}`;

/** Every stage of the Dockerfile. A stage of a person could start from one that gets the check. */
export const stagesBefore: ReadonlySet<string> = new Set([
  'manifests',
  'dependencies',
  'source',
  'watch',
  'build',
  'runtime',
]);
