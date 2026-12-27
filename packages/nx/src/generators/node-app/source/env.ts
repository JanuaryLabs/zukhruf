/** The line of env.ts below which a generator declares a variable. */
export const envSchemaMarker = 'const env = z.object({\n';

export function envTs(port: number): string {
  return `import z from 'zod';

import { flushLogs, log } from './logging.ts';

${envSchemaMarker}  PORT: z.string().optional().default('${port}'),
  // The bind address: 127.0.0.1 in .env, 0.0.0.0 in the image.
  HOST: z.string().min(1),
  // Kept a string: process.env stays string-valued so the ProcessEnv
  // augmentation below remains compatible with every Node API typed against
  // it (child_process env, etc.). Parse lists at the use site.
  ALLOWED_ORIGINS: z.string().default(''),
  // The commit the image was built from (the BUILD_SHA build arg of the
  // Dockerfile). /api/healthz reports it, so a deploy can tell the new
  // container from the old one. A process that is not an image has none.
  BUILD_SHA: z.string().min(1).optional(),
  // logging.ts reads these three, and BUILD_SHA, before this check runs. The
  // environment on each log event, which evlog would otherwise take from the
  // Node environment, production in every setup (ADR 0016). \`true\` for
  // readable logs (unset: JSON lines).
  DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'test', 'production']),
  LOG_PRETTY: z.enum(['true', 'false']).optional(),
  // The OTLP collector of the logs and the spans (unset: neither is sent).
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  // The SDK also takes grpc, over which evlog sends no log.
  OTEL_EXPORTER_OTLP_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
});

const parsed = env.safeParse(process.env);
if (!parsed.success) {
  log.error({
    event: 'environment.validation.failed',
    message:
      'Please check that all required environment variables are correctly set.',
    error: parsed.error,
  });
  await flushLogs();
  process.exit(1);
}
// Reassigning process.env to a plain object keeps the parsed (non-string)
// values intact; Node would stringify anything assigned to the real one.
process.env = Object.assign({}, process.env, parsed.data);

declare global {
  namespace NodeJS {
    interface ProcessEnv extends z.infer<typeof env> {}
  }
}
`;
}
