/**
 * Request lines are logged for every request. A path can hold content (a topic
 * is a path parameter), so the route template is logged, never the path itself.
 * Runs the real app with the logger in its production format.
 */
import type { NextFunction, Request, Response } from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';

jest.mock('../lib/prisma');
jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  requireAuth: (req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { user: unknown }).user = { id: 'u1' };
    next();
  },
}));

const MARKER = 'zqx-private-words';
const env = process.env.NODE_ENV;

let server: Server;
let base: string;
let find: jest.Mock;
let logs: { text: () => Promise<string>; restore: () => void };
let captureLogs: () => typeof logs;

beforeAll(async () => {
  process.env.NODE_ENV = 'production'; // read when the logger and the routes load
  const app = (await import('../app')).default;
  const { prisma } = await import('../lib/prisma');
  find = jest.fn();
  (prisma as unknown as Record<string, unknown>).innerWorkSession = { findMany: find };
  ({ captureLogs } = await import('../testing/log-capture'));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  process.env.NODE_ENV = env;
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => { logs = captureLogs(); });
afterEach(() => logs.restore());

const TOPIC_ROUTE = '/knowledge-base/topics/:tag';

it.each([
  ['a successful topic lookup', `/api/v1/knowledge-base/topics/${MARKER}%20a`, 200, `/api/v1${TOPIC_ROUTE}`],
  ['the same through /api', `/api/knowledge-base/topics/${MARKER}`, 200, `/api${TOPIC_ROUTE}`],
  ['a failing topic lookup', `/api/v1/knowledge-base/topics/${MARKER}`, 500, `/api/v1${TOPIC_ROUTE}`],
  ['a topic that cannot be decoded', `/api/v1/knowledge-base/topics/${MARKER}%zz`, 500, `/api/v1${TOPIC_ROUTE}`],
  ['a path no route matches', `/api/v1/nothing/${MARKER}`, 404, 'unmatched'],
  ['a query value', `/api/v1/people?sortBy=${MARKER}`, 200, '/api/v1/people'],
  ['a search', `/api/v1/knowledge-base/search?q=${MARKER}`, undefined, '/api/v1/knowledge-base/search'],
  ['a search whose "length" is text', `/api/v1/knowledge-base/search?q[length]=${MARKER}`, undefined, '/api/v1/knowledge-base/search'],
])('%s is logged without its content', async (_label, path, status, logged) => {
  if (status === 500) find.mockRejectedValue(new Error('connection refused'));
  else find.mockResolvedValue([]);

  const response = await fetch(base + path);
  await response.text();
  if (status) expect(response.status).toBe(status);

  const text = await logs.text();
  expect(text).toContain('{"level":"info","message":'); // production format
  expect(text).toMatch(new RegExp(`GET ${logged.replace(/[/:]/g, '\\$&')}\\S* \\(auth: `)); // on entry
  expect(text).toMatch(new RegExp(`GET ${logged.replace(/[/:]/g, '\\$&')}\\S* -> ${response.status}`)); // on finish
  if (status === 500) expect(text).toContain(`"path":"${logged}"`); // in the error handler
  expect(text).not.toContain(MARKER);
});
