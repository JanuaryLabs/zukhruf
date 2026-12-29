export const healthzRouteTs = `import type { Hono } from 'hono';

export default function (router: Hono): void {
  router.get('/healthz', (c) =>
    c.json({ status: 'ok', sha: process.env.BUILD_SHA ?? null }),
  );
}
`;
