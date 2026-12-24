export const healthzRouteTs = `import { validate } from '@sdk-it/hono/runtime';
import type { Hono } from 'hono';

// sdk-it documents this route from the JSDoc block directly above the
// statement.
export default function (router: Hono): void {
  /**
   * @openapi getHealthz
   * @tags health
   * @description Report whether the API is up, and the commit it was built from.
   */
  router.get(
    '/healthz',
    validate(() => ({})),
    async (c) => {
      return c.json({ status: 'ok', sha: process.env.BUILD_SHA ?? null });
    },
  );
}
`;
