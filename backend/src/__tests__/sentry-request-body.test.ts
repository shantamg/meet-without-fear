/**
 * Sentry's HTTP integration attaches request bodies (whole user messages) to
 * events and traces unless told not to. This runs the options server.ts really
 * passes against the real SDK, with delivery replaced by an in-memory list.
 */
import type { AddressInfo } from 'net';
import type { NodeOptions } from '@sentry/node';

const MARKER = 'zqx-private-words';
let options: NodeOptions | undefined;

jest.mock('@sentry/node', () => ({
  ...jest.requireActual('@sentry/node'),
  init: (passed: NodeOptions) => { options = passed; },
}));
jest.mock('dotenv/config', () => ({}));
jest.mock('../app', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/realtime-transcription', () => ({ attachRealtimeWebSocket: jest.fn() }));

it('sends no request body to Sentry', async () => {
  const http = jest.requireActual<typeof import('http')>('http');
  const listen = jest.spyOn(http.Server.prototype, 'listen').mockReturnThis();
  await import('../server');
  listen.mockRestore();
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('SIGINT');

  const Sentry = jest.requireActual<typeof import('@sentry/node')>('@sentry/node');
  const sent: string[] = [];
  Sentry.init({
    ...options,
    dsn: 'http://key@127.0.0.1:9/1',
    environment: 'production',
    enabled: true,
    transport: () => ({
      send: async (envelope) => { sent.push(JSON.stringify(envelope)); return {}; },
      flush: async () => true,
    }),
  });

  const server = http.createServer((req, res) => {
    req.on('data', () => undefined).on('end', () => {
      Sentry.captureMessage('boom', 'error');
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/m`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: MARKER }),
  });
  await Sentry.flush(2000);
  await new Promise((resolve) => server.close(resolve));
  await Sentry.close(1000);

  expect(sent.join('')).toContain('boom');
  expect(sent.join('')).not.toContain(MARKER);
});
