import * as fs from 'fs';
import * as path from 'path';
import * as Sentry from '@sentry/node';
import type { NodeOptions } from '@sentry/node';

/** Keys that may contain user names / PII — strip from Sentry context. */
const PII_KEYS = new Set([
  'name', 'firstName', 'guesser', 'subject',
  'guesserName', 'subjectName', 'partnerName',
  'userName', 'userAName', 'userBName',
  'email', 'clerkId', 'content', 'conversationSummary',
]);

/** What an event's message is replaced with. A message can repeat what a user sent. */
const MESSAGE_WITHHELD = '[message withheld]';

const LEVELS = ['fatal', 'error', 'warning', 'log', 'info', 'debug'];

type Json = Record<string, unknown>;
type Transport = ReturnType<typeof Sentry.makeNodeTransport>;
type Envelope = Parameters<Transport['send']>[0];
type TransportFactory = (options: Parameters<typeof Sentry.makeNodeTransport>[0]) => Transport;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The backend's own folder: the nearest one above this file that holds a package.json. */
const APP_ROOT = ((): string => {
  let dir = __dirname;
  while (!fs.existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
})();

const knownCodeFiles = new Map<string, boolean>();

/**
 * True for a file of this app or of a package it runs: a plain absolute path,
 * under the app's folder or a node_modules folder, that exists on disk. A
 * stack is parsed from text, and that text can hold what a user sent; a path
 * made up from it does not exist.
 */
function isCodeFile(filename: unknown): filename is string {
  if (typeof filename !== 'string' || filename.length > 300) return false;
  if (!/^(?:\/[A-Za-z0-9._@+-]+)+\.(?:[cm]?[jt]s)$/.test(filename) || path.normalize(filename) !== filename) return false;
  if (!filename.startsWith(`${APP_ROOT}/`) && !filename.includes('/node_modules/')) return false;
  let known = knownCodeFiles.get(filename);
  if (known === undefined) {
    known = fs.existsSync(filename);
    if (knownCodeFiles.size < 5000) knownCodeFiles.set(filename, known);
  }
  return known;
}

const isPosition = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 10_000_000;

/**
 * A stack frame reduced to a place in the code: file, line, column. Function
 * names, source lines and local variables do not leave. A frame that does not
 * name a code file is dropped.
 */
function rebuildFrames(frames: unknown): Json[] {
  return (Array.isArray(frames) ? frames : [])
    .filter((frame): frame is Json => isObject(frame) && isCodeFile(frame.filename))
    .slice(-100)
    .map((frame) => ({
      filename: frame.filename,
      ...(isPosition(frame.lineno) && { lineno: frame.lineno }),
      ...(isPosition(frame.colno) && { colno: frame.colno }),
      in_app: !(frame.filename as string).includes('/node_modules/'),
    }));
}

/** An exception: its class name and the places in its stack. The message is withheld. */
function rebuildException(exception: unknown): Json {
  const from = isObject(exception) ? exception : {};
  const handled = !(isObject(from.mechanism) && from.mechanism.handled === false);
  return {
    type: typeof from.type === 'string' && /^[A-Za-z_$][\w$]{0,63}$/.test(from.type) ? from.type : 'Error',
    value: MESSAGE_WITHHELD,
    stacktrace: { frames: rebuildFrames(isObject(from.stacktrace) ? from.stacktrace.frames : undefined) },
    mechanism: { type: 'generic', handled },
  };
}

/** An error event rebuilt from fixed values and an allow-list. Anything not named here does not leave. */
function rebuildErrorEvent(event: unknown, environment: string): Json {
  const from = isObject(event) ? event : {};
  const exceptions = isObject(from.exception) && Array.isArray(from.exception.values) ? from.exception.values : [];
  return {
    ...(typeof from.event_id === 'string' && /^[0-9a-f]{32}$/.test(from.event_id) && { event_id: from.event_id }),
    ...(typeof from.timestamp === 'number' && { timestamp: from.timestamp }),
    level: LEVELS.includes(from.level as string) ? from.level : 'error',
    platform: 'node',
    environment,
    ...(exceptions.length
      ? { exception: { values: exceptions.slice(0, 10).map(rebuildException) } }
      : { message: MESSAGE_WITHHELD }),
  };
}

/**
 * The one place everything sent to Sentry passes. Rebuilds the envelope:
 * - only error events leave; transactions, sessions, attachments, client
 *   reports and any other item are dropped;
 * - the envelope's headers keep the event id only (no trace header);
 * - each error event is rebuilt by rebuildErrorEvent.
 * Returns undefined when nothing is left to send.
 */
export function rebuildEnvelope(envelope: unknown, environment: string): Envelope | undefined {
  const [headers, items] = Array.isArray(envelope) ? envelope : [];
  const events = (Array.isArray(items) ? items : [])
    .filter((item) => Array.isArray(item) && isObject(item[0]) && item[0].type === 'event')
    .map((item) => [{ type: 'event' }, rebuildErrorEvent(item[1], environment)]);
  if (events.length === 0) return undefined;

  const eventId = isObject(headers) ? headers.event_id : undefined;
  return [
    {
      ...(typeof eventId === 'string' && /^[0-9a-f]{32}$/.test(eventId) && { event_id: eventId }),
      sent_at: new Date().toISOString(),
      sdk: { name: 'sentry.javascript.node', version: Sentry.SDK_VERSION },
    },
    events,
  ] as unknown as Envelope;
}

/** A transport that sends only what rebuildEnvelope keeps. */
export function exitFilterTransport(
  environment: string,
  makeInner: TransportFactory = Sentry.makeNodeTransport,
): TransportFactory {
  return (options) => {
    const inner = makeInner(options);
    return {
      send(envelope) {
        const rebuilt = rebuildEnvelope(envelope, environment);
        return rebuilt ? inner.send(rebuilt) : Promise.resolve({});
      },
      flush: (timeout) => inner.flush(timeout),
    };
  };
}

/**
 * Options for the backend's only `Sentry.init` (see server.ts).
 * Kept apart from server.ts so a test can initialise the SDK the same way.
 *
 * No request tracing: `tracesSampleRate` is 0, and the transport drops
 * transactions whatever the other options say.
 */
export function buildSentryOptions(): NodeOptions {
  const environment = process.env.NODE_ENV ?? 'development';
  return {
    dsn: process.env.SENTRY_DSN ?? '',
    environment,
    enabled: !!process.env.SENTRY_DSN,
    sendDefaultPii: false,
    // Pinned, because the SDK otherwise takes each from the environment: SENTRY_SPOTLIGHT
    // sends every envelope, unfiltered, to a second address before the transport;
    // SENTRY_TRACES_SAMPLE_RATE turns request tracing on; SENTRY_DEBUG prints events.
    spotlight: false,
    tracesSampleRate: 0,
    debug: false,
    // No stack is made up for a logger line: it would be parsed out of the line's own text.
    attachStacktrace: false,
    // Continue a caller's trace only when it names this project's organization.
    strictTraceContinuation: true,
    integrations: [
      // The SDK keeps no request headers, cookies, body, URL or query string on events,
      // and does not read request bodies. Its default for each is to send it.
      Sentry.requestDataIntegration({
        include: { cookies: false, data: false, headers: false, query_string: false, url: false },
      }),
      Sentry.httpIntegration({ maxIncomingRequestBodySize: 'none' }),
    ],
    transport: exitFilterTransport(environment),
    beforeSend(event) {
      // Drop development environment events to prevent local dev noise in Sentry
      if (event.environment === 'development') return null;

      // Strip PII from extra context (defense-in-depth)
      if (event.extra) {
        for (const key of Object.keys(event.extra)) {
          if (PII_KEYS.has(key)) {
            delete event.extra[key];
          }
        }
      }
      // Strip PII from breadcrumb data
      if (event.breadcrumbs) {
        for (const breadcrumb of event.breadcrumbs) {
          if (breadcrumb.data) {
            for (const key of Object.keys(breadcrumb.data)) {
              if (PII_KEYS.has(key)) {
                delete breadcrumb.data[key];
              }
            }
          }
        }
      }
      // Strip Sentry's automatic user context (can contain email, id, ip)
      if (event.contexts?.user) {
        delete event.contexts.user;
      }
      return event;
    },
  };
}
