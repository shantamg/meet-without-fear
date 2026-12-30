/**
 * MWF-BACKEND-1Y, against the real SDK: health checks make no transaction, and any other request's transaction gets
 * through the scrub hook, whose event reaches the live client.
 */
import { createServer, request, type Server } from 'http';
import type { AddressInfo } from 'net';
import * as Sentry from '@sentry/node';
import { sentryTracesSampler, type SentrySamplingContext } from '../sentry-sampling';
import { sentryScrubHooks } from '../sentry-scrub';

function rateFor(context: Partial<SentrySamplingContext>, parentRate?: number): number {
  return sentryTracesSampler({
    name: 'x',
    inheritOrSampleWith: (fallback: number) => parentRate ?? fallback,
    ...context,
  } as SentrySamplingContext);
}

describe('sentryTracesSampler', () => {
  it.each(['/health', '/health/', '/HEALTH', '/health?x=1', '/api/health', '/api/v1/health'])('skips %s', path => {
    expect(rateFor({ name: `GET ${path}` })).toBe(0);
    expect(rateFor({ attributes: { 'http.target': path } })).toBe(0);
    // A HEAD request's middleware span: only the request names the route.
    expect(rateFor({ name: 'query', normalizedRequest: { url: `http://127.0.0.1:3000${path}` } })).toBe(0);
  });

  it.each(['/api/v1/sessions', '/healthy', '/api/v1/sessions/health', '/api/tts?text=/health'])('samples %s', path => {
    expect(rateFor({ name: `GET ${path}`, normalizedRequest: { url: `https://api.example.com${path}` } })).toBe(1);
  });

  it("follows the caller's sampling decision, except for a health check", () => {
    expect(rateFor({ name: 'GET /api/v1/sessions' }, 0)).toBe(0);
    expect(rateFor({ name: 'GET /health' }, 1)).toBe(0);
  });
});

describe('the SDK with our options', () => {
  const sent: Array<{ type?: string; transaction?: string; exception?: unknown; tags?: unknown }> = [];
  let server: Server;

  beforeAll(async () => {
    Sentry.init({
      dsn: 'https://key@o1.ingest.example.invalid/1',
      environment: 'production',
      tracesSampler: sentryTracesSampler,
      ...sentryScrubHooks,
      transport: () => ({
        send: async envelope => {
          for (const [header, item] of envelope[1]) {
            if (header.type === 'transaction' || header.type === 'event') sent.push(item as (typeof sent)[number]);
          }
          return {};
        },
        flush: async () => true,
      }),
    });
    server = createServer((_req, res) => res.end('{}'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    await Sentry.close(1000);
  });

  function get(path: string): Promise<void> {
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, agent: false }, res => res.resume().on('end', resolve))
        .on('error', reject)
        .end();
    });
  }

  it('sends the scrubbed transaction of an ordinary request, none for a health check, and no hook error', async () => {
    await get('/health');
    await get('/api/v1/health');
    await get('/api/v1/invitations/01938c5e-7f2a-7b3c-9d4e-5f6a7b8c9d0e?ref=mail');
    for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 50));
    await Sentry.flush(1000);
    expect(sent.map(e => [e.type, e.transaction, e.tags])).toEqual([
      ['transaction', 'GET /api/v1/invitations/:id', undefined],
    ]);
  });
});
