/**
 * Regression test: what leaves the backend for Sentry.
 *
 * The test attacks the exit, not the fields. The SDK runs with the most
 * talkative options (tracing on, default integrations, sendDefaultPii), so
 * that everything it can collect about a request reaches the transport. Every
 * request header, the body, the query string, the host, a path segment and
 * the thrown error's message carry a marker.
 *
 * - "before the exit": the envelopes the SDK hands to the transport. Each
 *   marker must be in there, or the test would prove nothing.
 * - "sent": what the exit filter passes on. No marker may be anywhere in it,
 *   envelope and item headers included.
 *
 * Nothing goes on the network and no real DSN is used. Every value is synthetic.
 */
import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import express from 'express';
import * as Sentry from '@sentry/node';
import { buildSentryOptions, exitFilterTransport, rebuildEnvelope } from '../sentry-options';

/** Lower case, so a marker survives where the SDK lower-cases (host names, header names). */
const marker = (what: string): string => `synthetic-${what}-marker-7c2e`;
const MARKER_PATTERN = /synthetic-[a-z-]+-marker-7c2e/g;

const BODY_MARKER = marker('body');
const QUERY_MARKER = marker('query');
const PATH_MARKER = marker('path-segment');
const ERROR_MESSAGE_MARKER = marker('error-message');
const LOG_MESSAGE_MARKER = marker('log-message');
const EXTRA_MARKER = marker('log-extra');
const OUTGOING_FETCH_MARKER = marker('outgoing-fetch');
const FRAME_FILE_MARKER = marker('forged-frame-file');
const FRAME_FUNCTION_MARKER = marker('forged-frame-function');
const REAL_FILE_FUNCTION_MARKER = marker('forged-function-on-a-real-file');
const LOG_FRAME_MARKER = marker('log-line-shaped-as-a-frame');
/** Set in the environment before Sentry.init: the SDK reads these on its own. */
const ENV_RELEASE_MARKER = marker('env-release');
const ENV_NAME_MARKER = marker('env-server-name');
const ENV_ONLY_MARKERS = [marker('env-environment'), marker('env-baggage')];
/** Valid ids for a sentry-trace header: all the SDK accepts there is hex. */
const TRACE_ID_MARKER = 'feedfacefeedfacefeedfacefeedface';
const SPAN_ID_MARKER = 'deadbeefdeadbeef';

/** Sent with every request. Each value is, or contains, its own marker. */
const COMMON_HEADERS: Record<string, string> = {
  Authorization: `Bearer ${marker('authorization')}`,
  Cookie: `__session=${marker('session-cookie')}; other=${marker('other-cookie')}`,
  'User-Agent': marker('user-agent'),
  'X-Forwarded-For': '203.0.113.77, 10.0.0.1',
  'X-Real-Ip': '198.51.100.23',
  Forwarded: `for=192.0.2.43;host=${marker('forwarded')}.invalid;proto=https`,
  Referer: `https://${marker('referer')}.invalid/page?r=${marker('referer-query')}`,
  Origin: `https://${marker('origin')}.invalid`,
  'Accept-Language': marker('accept-language'),
  'X-Request-Id': marker('request-id'),
  'X-Synthetic-Header': marker('custom-header'),
};

/** One request per case: the headers a client or a proxy can use to name the host, the protocol and the trace. */
const CASES: Array<{ name: string; headers: Record<string, string> }> = [
  { name: 'direct', headers: { Host: `${marker('host-direct')}.invalid` } },
  {
    // A protocol list makes the SDK's absolute URL unparseable; it then names the transaction after the whole URL.
    name: 'a proxy that sends a protocol list',
    headers: { Host: `${marker('host-proxy')}.invalid:8080`, 'X-Forwarded-Proto': 'https, http' },
  },
  {
    // The SDK builds its URL from the forwarded host, so a slash in it becomes part of the path.
    name: 'a proxy that forwards a host with a path in it',
    headers: {
      Host: `${marker('host-inner')}.invalid`,
      'X-Forwarded-Host': `proxy.invalid/${marker('forwarded-host')}`,
      'X-Forwarded-Proto': `${marker('forwarded-proto')}, http`,
    },
  },
  {
    // A caller's trace: the SDK continues it and copies every sentry-* baggage entry into the envelope's trace header.
    name: 'a caller that sends a trace and baggage',
    headers: {
      Host: `${marker('host-traced')}.invalid`,
      'sentry-trace': `${TRACE_ID_MARKER}-${SPAN_ID_MARKER}-1`,
      baggage: [
        `sentry-trace_id=${TRACE_ID_MARKER}`,
        `sentry-environment=${marker('baggage-environment')}`,
        `sentry-release=${marker('baggage-release')}`,
        `sentry-public_key=${marker('baggage-public-key')}`,
        `sentry-transaction=${marker('baggage-transaction')}%3Fq%3D${marker('baggage-transaction-query')}`,
        `sentry-user_segment=${marker('baggage-user-segment')}`,
        `sentry-anything=${marker('baggage-unknown-field')}`,
        `other=${marker('baggage-foreign-entry')}`,
      ].join(','),
    },
  },
];

const MARKERS: string[] = [
  BODY_MARKER,
  QUERY_MARKER,
  PATH_MARKER,
  ERROR_MESSAGE_MARKER,
  LOG_MESSAGE_MARKER,
  EXTRA_MARKER,
  OUTGOING_FETCH_MARKER,
  FRAME_FILE_MARKER,
  FRAME_FUNCTION_MARKER,
  REAL_FILE_FUNCTION_MARKER,
  LOG_FRAME_MARKER,
  ENV_RELEASE_MARKER,
  ENV_NAME_MARKER,
  TRACE_ID_MARKER,
  SPAN_ID_MARKER,
  '203.0.113.77',
  '198.51.100.23',
  '192.0.2.43',
  ...[...Object.values(COMMON_HEADERS), ...CASES.flatMap((c) => Object.values(c.headers))].flatMap(
    (value) => value.match(MARKER_PATTERN) ?? [],
  ),
];

/** Serialized envelopes as the SDK hands them to the transport, and as the exit filter passes them on. */
const beforeExit: string[] = [];
const sent: string[] = [];
/** Bodies received by a local stand-in for a Spotlight sidecar, the SDK's second way out. */
const spotlight: string[] = [];

type Item = { header: Record<string, unknown>; payload: Record<string, any> };

function itemsOf(envelopes: string[]): Item[] {
  return envelopes.flatMap((envelope) =>
    (JSON.parse(envelope)[1] as Array<[Item['header'], Item['payload']]>).map(([header, payload]) => ({
      header,
      payload,
    })),
  );
}

/** Where a value sits in the envelopes that carry it, for the failure message. */
function excerpts(envelopes: string[], value: string): string[] {
  return envelopes
    .filter((envelope) => envelope.includes(value))
    .map((envelope) => {
      const at = envelope.indexOf(value);
      return envelope.slice(Math.max(0, at - 80), at + value.length + 20);
    });
}

/** Sends one HTTP/1.1 request over a raw socket, so the SDK's client-side instrumentation sees nothing. */
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    socket.on('data', (chunk) => (response += chunk.toString()));
    socket.on('end', () => resolve(response));
    socket.on('error', reject);
  });
}

describe('the options the server gives Sentry.init', () => {
  it('send through the exit filter and trace no requests', () => {
    const options = buildSentryOptions();
    expect(options.transport).toBeDefined();
    expect(options.tracesSampleRate).toBe(0);
    expect(options.tracesSampler).toBeUndefined();
    expect(options.sendDefaultPii).toBe(false);
    // Each of these is otherwise taken from the environment.
    expect(options.spotlight).toBe(false);
    expect(options.debug).toBe(false);
    expect(options.attachStacktrace).toBe(false);
    expect(options.environment).toBe('test');
  });
});

describe('rebuildEnvelope on an envelope full of unexpected fields', () => {
  const hostile = marker('hostile');
  const frame = {
    filename: __filename,
    abs_path: hostile,
    function: hostile,
    module: hostile,
    lineno: 3,
    colno: hostile,
    context_line: hostile,
    pre_context: [hostile],
    post_context: [hostile],
    vars: { token: hostile },
    [hostile]: hostile,
  };
  /** Frames that name no code file of the app: each is dropped whole. */
  const forgedFrames = [
    { filename: `/tmp/${hostile}.js`, lineno: 1 },
    { filename: `${__dirname}/${hostile}.ts`, lineno: 1 },
    { filename: `${__dirname}/../__tests__/sentry-request-data.test.ts`, lineno: 1 },
    { filename: '/etc/hostname', lineno: 1 },
    { filename: 'node:internal/process/task_queues', lineno: 1 },
    { filename: `${__filename}?${hostile}`, lineno: 1 },
    { filename: hostile },
    { lineno: 1 },
    hostile,
  ];
  const event = {
    event_id: 'a'.repeat(32),
    timestamp: 1,
    level: hostile,
    platform: hostile,
    environment: hostile,
    release: hostile,
    server_name: hostile,
    transaction: hostile,
    message: hostile,
    logentry: { message: hostile, params: [hostile] },
    exception: {
      values: [
        { type: hostile, value: hostile, module: hostile, stacktrace: { frames: [...forgedFrames, frame] }, mechanism: { type: hostile, data: { hostile } } },
        { type: 'TypeError', value: hostile, stacktrace: { frames: [frame], [hostile]: hostile } },
      ],
    },
    request: { url: hostile, headers: { authorization: hostile }, data: hostile },
    user: { id: hostile, ip_address: hostile },
    tags: { [hostile]: hostile },
    extra: { voice: hostile },
    contexts: { trace: { trace_id: hostile, data: { 'http.url': hostile } }, [hostile]: { hostile } },
    breadcrumbs: [{ category: 'http', data: { url: hostile, 'http.query': hostile } }],
    fingerprint: [hostile],
    modules: { [hostile]: hostile },
    sdk: { name: hostile, version: hostile, integrations: [hostile] },
    [hostile]: hostile,
  };
  const envelope = [
    { event_id: hostile, sent_at: hostile, dsn: hostile, sdk: { name: hostile }, trace: { transaction: hostile, [hostile]: hostile }, [hostile]: hostile },
    [
      [{ type: 'event', [hostile]: hostile }, event],
      [{ type: 'transaction' }, { transaction: hostile, spans: [{ data: { 'http.url': hostile } }] }],
      [{ type: 'session' }, { attrs: { user_agent: hostile } }],
      [{ type: 'attachment', filename: hostile }, hostile],
      [{ type: 'client_report' }, { discarded_events: [{ reason: hostile }] }],
      [{ type: hostile }, { hostile }],
    ],
  ];

  it('keeps one error event with its class names and stack, and nothing unexpected', () => {
    const rebuilt = rebuildEnvelope(envelope, 'test') as unknown as [Record<string, unknown>, Array<[any, any]>];
    expect(JSON.stringify(rebuilt)).not.toContain(hostile);

    const [headers, items] = rebuilt;
    expect(Object.keys(headers).sort()).toEqual(['sdk', 'sent_at']);
    expect(items.map(([header]) => header)).toEqual([{ type: 'event' }]);
    expect(items[0][1]).toEqual({
      event_id: 'a'.repeat(32),
      timestamp: 1,
      level: 'error',
      platform: 'node',
      environment: 'test',
      exception: {
        values: ['Error', 'TypeError'].map((type) => ({
          type,
          value: '[message withheld]',
          stacktrace: {
            frames: [{ filename: __filename, lineno: 3, in_app: true }],
          },
          mechanism: { type: 'generic', handled: true },
        })),
      },
    });
  });

  it('sends nothing when no error event is left', () => {
    expect(rebuildEnvelope([{}, [[{ type: 'transaction' }, { transaction: hostile }]]], 'test')).toBeUndefined();
    expect(rebuildEnvelope(hostile, 'test')).toBeUndefined();
  });
});

describe('what leaves for Sentry when requests fail', () => {
  let server: http.Server;
  let sidecar: http.Server;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    sidecar = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        spotlight.push(body);
        res.end();
      });
    });
    await new Promise<void>((resolve) => sidecar.listen(0, '127.0.0.1', resolve));
    // What an operator, a platform or a stray .env could set. The server's options must not let any of it through.
    Object.assign(process.env, {
      SENTRY_SPOTLIGHT: `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}/stream`,
      SENTRY_TRACES_SAMPLE_RATE: '1',
      SENTRY_DEBUG: '1',
      SENTRY_RELEASE: ENV_RELEASE_MARKER,
      SENTRY_NAME: ENV_NAME_MARKER,
      SENTRY_ENVIRONMENT: ENV_ONLY_MARKERS[0],
      SENTRY_USE_ENVIRONMENT: '1',
      SENTRY_TRACE: `${TRACE_ID_MARKER}-${SPAN_ID_MARKER}-1`,
      SENTRY_BAGGAGE: `sentry-trace_id=${TRACE_ID_MARKER},sentry-anything=${ENV_ONLY_MARKERS[1]}`,
    });

    const capture: Parameters<typeof exitFilterTransport>[1] = (options) =>
      Sentry.createTransport(options, async (request) => {
        const body = typeof request.body === 'string' ? request.body : Buffer.from(request.body).toString('utf8');
        // One line per header or payload, as on the wire: keep it as [headers, [[item header, payload]]].
        const [headers, ...rest] = body.split('\n').map((line) => JSON.parse(line));
        const items = [];
        for (let i = 0; i + 1 < rest.length; i += 2) items.push([rest[i], rest[i + 1]]);
        sent.push(JSON.stringify([headers, items]));
        return { statusCode: 200 };
      });

    Sentry.init({
      ...buildSentryOptions(),
      dsn: 'http://0123456789abcdef0123456789abcdef@127.0.0.1:9/1',
      enabled: true,
      // The SDK at its most talkative, so the exit filter alone is what is tested.
      tracesSampleRate: 1.0,
      sendDefaultPii: true,
      strictTraceContinuation: false,
      integrations: [],
      transport: (options) => {
        const filtered = exitFilterTransport('test', capture)(options);
        return {
          send(envelope) {
            beforeExit.push(JSON.stringify(envelope));
            return filtered.send(envelope);
          },
          flush: (timeout) => filtered.flush(timeout),
        };
      },
    });

    const app = express();
    app.use(express.json());
    app.get('/upstream', (_req, res) => res.json({ ok: true }));
    app.post('/api/synthetic/:id', async (req, res) => {
      // An outgoing request with a query string, as the backend makes to other services.
      const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upstream`;
      await (await fetch(`${upstream}?key=${OUTGOING_FETCH_MARKER}`)).text();
      // The calls the logger's transport makes for an error-level line inside a request.
      // 1. An error whose message repeats what the user sent.
      const failure = new Error(`${ERROR_MESSAGE_MARKER}: could not handle ${req.body?.message}`);
      Sentry.captureException(failure);
      // 2. As logger.ts does it: a new Error given the logged stack text. That text starts with the message, and
      //    a message that repeats input shaped like stack lines is parsed into frames.
      const logged = new Error('logged');
      logged.stack = [
        'Error: could not handle',
        `    at ${FRAME_FUNCTION_MARKER} (/tmp/${FRAME_FILE_MARKER}.js:1:1)`,
        `    at ${REAL_FILE_FUNCTION_MARKER} (${__filename}:1:1)`,
        ...(failure.stack ?? '').split('\n').slice(1),
      ].join('\n');
      Sentry.captureException(logged, { extra: { voice: EXTRA_MARKER } });
      // 3. A plain line, here with a second line shaped like a stack frame.
      Sentry.captureMessage(`${LOG_MESSAGE_MARKER} for ${req.params.id}\n    at ${LOG_FRAME_MARKER} (${__filename}:1:1)`, {
        level: 'error',
        extra: { voice: EXTRA_MARKER },
      });
      res.status(500).json({ received: typeof req.body?.message });
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const body = JSON.stringify({ message: BODY_MARKER });
    for (const { headers } of CASES) {
      const response = await rawRequest(
        (server.address() as AddressInfo).port,
        [
          `POST /api/synthetic/${PATH_MARKER}?text=${QUERY_MARKER}&voice=x HTTP/1.1`,
          ...Object.entries({ ...COMMON_HEADERS, ...headers }).map(([name, value]) => `${name}: ${value}`),
          'Content-Type: application/json',
          `Content-Length: ${Buffer.byteLength(body)}`,
          'Connection: close',
          '',
          body,
        ].join('\r\n'),
      );
      expect(response).toContain('HTTP/1.1 500');
      expect(response).toContain('"received":"string"');
    }

    await Sentry.flush(5000);
    // Time for anything on its way to the sidecar to arrive.
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => sidecar.close(resolve));
    await Sentry.close(2000);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });

  describe('before the exit (proof that there is something to filter)', () => {
    it('has a distinct marker for everything the requests carry', () => {
      expect(new Set(MARKERS).size).toBe(MARKERS.length);
      // The bare protocol list is the one value with no marker: it is there to break the SDK's URL.
      const values = [...Object.values(COMMON_HEADERS), ...CASES.flatMap((c) => Object.values(c.headers))];
      for (const value of values.filter((v) => v !== 'https, http')) {
        expect(MARKERS.filter((m) => value.includes(m)).length).toBeGreaterThanOrEqual(1);
      }
    });

    it.each(MARKERS)('carries %s', (value) => {
      expect(excerpts(beforeExit, value).length).toBeGreaterThanOrEqual(1);
    });

    it('carries a transaction with an http.server span for every request', () => {
      const transactions = itemsOf(beforeExit).filter((item) => item.header.type === 'transaction');
      const serverSpans = transactions.filter((item) => item.payload.contexts?.trace?.op === 'http.server');
      // One per failing request, one per outgoing request it makes to /upstream.
      expect(serverSpans).toHaveLength(2 * CASES.length);
      expect(
        serverSpans.filter((item) => JSON.stringify(item.payload).includes(PATH_MARKER)).length,
      ).toBeGreaterThanOrEqual(CASES.length);
    });

    it('carries request headers, body and trace header on error events, and an outgoing-request breadcrumb', () => {
      const errors = itemsOf(beforeExit).filter((item) => item.header.type === 'event');
      expect(errors).toHaveLength(3 * CASES.length);
      for (const { payload } of errors) {
        expect(payload.request.headers.authorization).toBe(COMMON_HEADERS.Authorization);
        expect(payload.request.data).toContain(BODY_MARKER);
      }
      const breadcrumbs = errors
        .flatMap(({ payload }) => payload.breadcrumbs ?? [])
        .filter((b: any) => b.category === 'http' && JSON.stringify(b).includes(OUTGOING_FETCH_MARKER));
      expect(breadcrumbs.length).toBeGreaterThanOrEqual(1);
      expect(
        beforeExit.map((envelope) => JSON.parse(envelope)[0].trace).filter((trace) => trace?.anything).length,
      ).toBeGreaterThanOrEqual(1);
    });

    it('carries forged stack frames, with what the message held as file and function names', () => {
      const frames = itemsOf(beforeExit)
        .filter((item) => item.header.type === 'event')
        .flatMap(({ payload }) => payload.exception?.values?.[0]?.stacktrace?.frames ?? []);
      expect(frames.filter((f: any) => f.filename === `/tmp/${FRAME_FILE_MARKER}.js`)).toHaveLength(CASES.length);
      expect(frames.filter((f: any) => f.function === FRAME_FUNCTION_MARKER)).toHaveLength(CASES.length);
      expect(
        frames.filter((f: any) => f.function === REAL_FILE_FUNCTION_MARKER && f.filename === __filename),
      ).toHaveLength(CASES.length);
    });
  });

  describe('the second way out (Spotlight, switched on in the environment)', () => {
    it('receives nothing', () => {
      expect(process.env.SENTRY_SPOTLIGHT).toContain('/stream');
      expect(Sentry.getClient()?.getIntegrationByName('Spotlight')).toBeUndefined();
      expect(spotlight).toEqual([]);
    });
  });

  describe('sent', () => {
    it('is every error event and nothing else', () => {
      expect(sent).toHaveLength(3 * CASES.length);
      for (const envelope of sent) {
        const [headers, items] = JSON.parse(envelope);
        expect(Object.keys(headers).sort()).toEqual(['event_id', 'sdk', 'sent_at']);
        expect(headers.sdk).toEqual({ name: 'sentry.javascript.node', version: Sentry.SDK_VERSION });
        expect(items.map(([header]: [Record<string, unknown>]) => header)).toEqual([{ type: 'event' }]);
      }
    });

    it('still says where each error happened, and only that', () => {
      const events = itemsOf(sent).map(({ payload }) => payload);
      for (const payload of events) {
        expect(payload.level).toBe('error');
        expect(payload.environment).toBe('test');
        expect(Object.keys(payload).sort()).toEqual(
          ['environment', 'event_id', payload.exception ? 'exception' : 'message', 'level', 'platform', 'timestamp'].sort(),
        );
      }
      // Two errors per request with a stack, one log line without.
      expect(events.filter((payload) => payload.message === '[message withheld]')).toHaveLength(CASES.length);
      const exceptions = events.filter((payload) => payload.exception).map((payload) => payload.exception.values);
      expect(exceptions).toHaveLength(2 * CASES.length);
      for (const values of exceptions) {
        expect(values).toHaveLength(1);
        expect(Object.keys(values[0]).sort()).toEqual(['mechanism', 'stacktrace', 'type', 'value']);
        expect(values[0].type).toBe('Error');
        expect(values[0].value).toBe('[message withheld]');
        const { frames } = values[0].stacktrace;
        expect(frames.map((frame: any) => frame.filename)).toContain(__filename);
        for (const frame of frames) {
          expect(Object.keys(frame).filter((key) => !['filename', 'lineno', 'colno', 'in_app'].includes(key))).toEqual([]);
          expect(require('fs').existsSync(frame.filename)).toBe(true);
        }
      }
    });

    it.each(MARKERS)('carries %s nowhere', (value) => {
      expect(excerpts(sent, value)).toEqual([]);
    });

    it.each(ENV_ONLY_MARKERS)('carries %s (from the environment) nowhere', (value) => {
      expect(excerpts(sent, value)).toEqual([]);
    });

    it('carries no marker of any kind', () => {
      expect(sent.flatMap((envelope) => envelope.match(MARKER_PATTERN) ?? [])).toEqual([]);
    });
  });
});
