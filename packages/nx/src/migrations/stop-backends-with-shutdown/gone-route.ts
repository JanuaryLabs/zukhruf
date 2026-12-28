import * as ts from 'typescript';

/**
 * A /healthz with no /api before it. The key of a document of OpenAPI
 * ('/healthz': …) and the name of an endpoint in a client ('GET /healthz') are
 * paths below /api, and /healthz.route.ts is a file.
 */
const goneRoute = /(?<!\/api|['"`][A-Z]+ )\/healthz(?![\w-]|\.\w|['"]\s*:)/g;
const typescript = /\.[cm]?tsx?$/;

/** The line of each place in a file that names the route which terminus answered. */
export function goneRouteLines(path: string, text: string): number[] {
  const places = Array.from(text.matchAll(goneRoute), ({ index }) => index);
  if (places.length === 0) return [];
  const mounted = typescript.test(path) ? mountedRoutes(path, text) : [];
  const lines = places
    .filter((place) => !mounted.includes(place))
    .map((place) => text.slice(0, place).split('\n').length);
  return [...new Set(lines)];
}

/** Where a router names a path that it mounts, `router.get('/healthz', …, handler)`: the app puts it below /api. */
function mountedRoutes(path: string, text: string): number[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
  const found: number[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.arguments.length > 1
    ) {
      const [route] = node.arguments;
      if (route !== undefined && ts.isStringLiteralLike(route))
        found.push(route.getStart(source) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
