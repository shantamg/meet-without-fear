import type { Request } from 'express';

/** Logged when no route matches. The path itself could hold anything. */
export const UNMATCHED_ROUTE = 'unmatched';

interface Layer {
  regexp: RegExp & { fast_slash?: boolean };
  keys: unknown[];
  route?: { path: unknown; methods: Record<string, boolean | undefined> };
  handle: { stack?: Layer[] };
}

function find(stack: Layer[], method: string, path: string, prefix: string): string | undefined {
  for (const layer of stack) {
    if (layer.route) {
      const { methods, path: template } = layer.route;
      const accepts = methods[method] || methods._all || (method === 'head' && methods.get);
      if (accepts && layer.regexp.test(path)) {
        return typeof template === 'string' ? prefix + template : `${prefix}/(pattern)`;
      }
    } else if (layer.handle.stack) {
      const mount = layer.regexp.fast_slash ? '' : layer.regexp.exec(path)?.[0];
      if (mount === undefined) continue;
      const mounted = layer.keys.length > 0 ? '/(parameter)' : mount.replace(/\/$/, '');
      const found = find(layer.handle.stack, method, path.slice(mount.length) || '/', prefix + mounted);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * The template of the route a request goes to, such as
 * `/api/v1/knowledge-base/topics/:tag`, for use in logs. A path parameter can
 * be session content (here, a topic), so the path itself must not be logged.
 *
 * Express sets `req.route` only once a route has run, which is too late for
 * the line logged on entry, so this reads the app's own route table.
 */
export function routeTemplate(req: Request): string {
  try {
    const { stack } = (req.app as unknown as { _router: { stack: Layer[] } })._router;
    return find(stack, req.method.toLowerCase(), req.originalUrl.split('?')[0], '') ?? UNMATCHED_ROUTE;
  } catch {
    return UNMATCHED_ROUTE;
  }
}
