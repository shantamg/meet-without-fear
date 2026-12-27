/**
 * What reaches Sentry from the options server.ts really passes, read off the
 * wire: the real SDK and its real transport deliver to a local stand-in.
 * lib/__tests__/sentry-request-data.test.ts attacks the filter in more depth.
 */
import type { IncomingMessage, Server } from 'http';
import type { AddressInfo } from 'net';
import { connect } from 'net';
import { gunzipSync } from 'zlib';
import type { NodeOptions } from '@sentry/node';

const secret = (what: string) => `zqx-${what}-private`;
const SECRETS = ['body', 'query', 'path', 'authorization', 'cookie', 'crisis-preview', 'crisis-message', 'log-line'];
let options: NodeOptions | undefined;

jest.mock('@sentry/node', () => {
  const actual = jest.requireActual('@sentry/node');
  return { ...actual, init: (passed: NodeOptions) => { options = passed; } };
});
jest.mock('dotenv/config', () => ({}));
jest.mock('../app', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/realtime-transcription', () => ({ attachRealtimeWebSocket: jest.fn() }));

it('delivers errors to Sentry without anything from the request or the log line', async () => {
  const http = jest.requireActual<typeof import('http')>('http');
  const Sentry = jest.requireActual<typeof import('@sentry/node')>('@sentry/node');
  const listen = (server: Server) =>
    new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

  const wire: string[] = [];
  const sentry = http.createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
      const raw = Buffer.concat(chunks);
      wire.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
      res.end('{}');
    });
  });
  const sentryPort = await listen(sentry);

  // The logger adds its Sentry transport only when a DSN is set at load time.
  process.env.SENTRY_DSN = `http://key@127.0.0.1:${sentryPort}/1`;
  const blocked = jest.spyOn(http.Server.prototype, 'listen').mockReturnThis();
  await import('../server');
  blocked.mockRestore();
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('SIGINT');
  const { logger } = await import('../lib/logger');
  const { detectCrisis } = await import('../services/crisis-detector');
  logger.silent = false;
  logger.transports.filter((t) => t.constructor.name === 'Console').forEach((t) => { t.silent = true; });

  const transactions: string[] = [];
  Sentry.init({
    ...options,
    environment: 'production', // beforeSend drops development events
    tracesSampleRate: 1, // make the SDK build a transaction whatever server.ts asks for
    beforeSendTransaction: (event) => {
      if (event.transaction?.includes('/envelope')) return null; // a delivery to the stand-in, traced in turn
      transactions.push(JSON.stringify([event.transaction, event.request, event.contexts?.trace?.data]));
      return event;
    },
  });

  const app = http.createServer((req, res) => {
    req.on('data', () => undefined).on('end', () => {
      expect(detectCrisis(`${secret('crisis-message')} I want to kill myself`).severity).toBe('emergency');
      logger.error('[Crisis] shaped like the line main logs', { messagePreview: secret('crisis-preview') });
      logger.error(`${secret('log-line')} failed:`, new Error(secret('log-line')));
      res.end('ok');
    });
  });
  // Over a bare socket: a request made with fetch here would be instrumented too, and marked "do not trace".
  const body = JSON.stringify({ content: secret('body') });
  const socket = connect(await listen(app), '127.0.0.1');
  socket.resume().write([
    `POST /topics/${secret('path')}?q=${secret('query')} HTTP/1.1`,
    'Host: localhost',
    'Content-Type: application/json',
    `Authorization: Bearer ${secret('authorization')}`,
    `Cookie: s=${secret('cookie')}`,
    `Content-Length: ${body.length}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n'));
  await new Promise((resolve) => socket.on('close', resolve));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await Sentry.flush(3000);
  await new Promise((resolve) => app.close(resolve));
  await Sentry.close(1000);
  await new Promise((resolve) => sentry.close(resolve));
  delete process.env.SENTRY_DSN;

  const sent = wire.join('\n');
  // The request did produce a transaction holding the path and query, and all three error lines arrived.
  expect(transactions.join('')).toContain(secret('query'));
  expect(sent.match(/"type":"event"/g)).toHaveLength(3);
  expect(SECRETS.filter((what) => sent.includes(secret(what)))).toEqual([]);
  expect(sent).not.toContain('"type":"transaction"');
});
