/**
 * What a Sentry hook sends when its scrubber fails (MWF-BACKEND-1Y): enough to see that an event happened, where,
 * and which error class, and nothing that can hold user content. No message, URL, transaction name, breadcrumb,
 * extra, request, user or span. Used by the backend's and mobile's hooks alike.
 */
const EVENT_KEYS = [
  'event_id',
  'type',
  'timestamp',
  'start_timestamp',
  'level',
  'platform',
  'environment',
  'release',
  'dist',
];
const TRACE_KEYS = ['trace_id', 'span_id', 'parent_span_id', 'op', 'status', 'origin'];
const FRAME_KEYS = ['filename', 'function', 'module', 'lineno', 'colno', 'in_app'];

type Json = Record<string, unknown>;

/** `value[key]`, or undefined when there is none or reading it throws. */
function read(value: unknown, key: string): unknown {
  try {
    return value !== null && typeof value === 'object' ? (value as Json)[key] : undefined;
  } catch {
    return undefined;
  }
}

/** The listed keys that hold a string, number or boolean. A string ends at its first `?` or `#` (a frame's URL). */
function primitives(value: unknown, keys: string[]): Json {
  const out: Json = {};
  for (const key of keys) {
    const v = read(value, key);
    if (typeof v === 'string') out[key] = v.replace(/[?#][\s\S]*$/, '');
    else if (typeof v === 'number' || typeof v === 'boolean') out[key] = v;
  }
  return out;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? Array.from(value) : [];
}

function minimalException(value: unknown): Json {
  const frames = list(read(read(value, 'stacktrace'), 'frames'));
  return { ...primitives(value, ['type']), stacktrace: { frames: frames.map(f => primitives(f, FRAME_KEYS)) } };
}

/** The minimal copy of `event`, tagged `scrub_failed`, or null (drop the event) if even that cannot be built. */
export function minimalSentryEvent<E>(event: E): E | null {
  try {
    const out: Json = { ...primitives(event, EVENT_KEYS), tags: { scrub_failed: 'true' } };
    const trace = primitives(read(read(event, 'contexts'), 'trace'), TRACE_KEYS);
    if (trace.trace_id) out.contexts = { trace };
    const exceptions = list(read(read(event, 'exception'), 'values'));
    if (exceptions.length > 0) out.exception = { values: exceptions.map(minimalException) };
    if (out.type === 'transaction') {
      out.transaction = '[scrub failed]';
      out.spans = [];
    }
    return out as E;
  } catch {
    return null;
  }
}
