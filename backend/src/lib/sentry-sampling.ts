/**
 * Which requests become Sentry transactions: all of them except health checks, which load balancers and the deploy
 * poll constantly and which say nothing about performance (MWF-BACKEND-1Y).
 */
import type { NodeOptions } from '@sentry/node';

export type SentrySamplingContext = Parameters<NonNullable<NodeOptions['tracesSampler']>>[0];

const TRACES_SAMPLE_RATE = 1.0;

/** The health routes (app.ts, routes/index.ts), matched as Express does: any case, an optional trailing slash. */
const HEALTH_PATH = /^(?:\/api(?:\/v1)?)?\/health\/?$/i;

/** The path of an absolute URL or a request target. */
function pathOf(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]{0,31}:\/\/[^/?#]*/i, '').replace(/[?#][\s\S]*$/, '');
}

/**
 * Read from the request, not only the span: for a HEAD request the SDK starts no server span, so each Express
 * middleware span becomes a transaction of its own (`query`, `expressInit`), whose name says nothing of the route.
 */
function isHealthCheck({ name, attributes, normalizedRequest }: SentrySamplingContext): boolean {
  const candidates = [
    normalizedRequest?.url,
    attributes?.['http.target'],
    attributes?.['url.path'],
    typeof name === 'string' ? name.replace(/^[A-Z]+ /, '') : undefined,
  ];
  return candidates.some(url => typeof url === 'string' && HEALTH_PATH.test(pathOf(url)));
}

/** `tracesSampler`: never a health check; otherwise the caller's decision if it sent one, else every request. */
export function sentryTracesSampler(context: SentrySamplingContext): number {
  return isHealthCheck(context) ? 0 : context.inheritOrSampleWith(TRACES_SAMPLE_RATE);
}
