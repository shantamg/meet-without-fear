/**
 * Until it is claimed, an invitation's id is its bearer secret: whoever reads it can claim the invitation and join
 * the session (M20). Telemetry records it in places our own log lines do not reach: request URLs, span attributes,
 * transaction names, network and console breadcrumbs (AR1-10, review 2026-12-10). These redact it there, on the
 * backend and on mobile alike.
 */

/** `/invitations/<id>` (the API): every segment after it is the id. */
const API_PATH = /(\/invitations\/)[^/?#\s"'`]+/gi;
/**
 * `/invitation/<id>` (the web link, the app route). Only an id-shaped segment: the API also has fixed words there,
 * `/sessions/:id/invitation/confirm` (AR2-12).
 */
const LINK_PATH = /(\/invitation\/)[0-9a-z_-]{16,}/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const NAMES_INVITATION = /invitation/i;

/**
 * The text with every invitation id replaced by `:id`: the path segment after `/invitations/` or `/invitation/`, and
 * any UUID in a text that mentions an invitation (a console line, an error message), or every UUID when `named` says
 * the text's key or a sibling names an invitation. A text that names no invitation keeps its ids: session and user
 * ids are not secrets.
 */
export function redactInvitationRefs(text: string, named = false): string {
  const out = text.replace(API_PATH, '$1:id').replace(LINK_PATH, '$1:id');
  return named || NAMES_INVITATION.test(out) ? out.replace(UUID, ':id') : out;
}

const MAX_DEPTH = 16;
/** Stands in for a value that cannot be inspected: nothing unredacted is returned in its place. */
const UNREADABLE = '[redacted]';

/** Clones already made, one map per `named`: an object shared by a named and an unnamed path is redacted for each. */
interface Clones {
  named: WeakMap<object, unknown>;
  unnamed: WeakMap<object, unknown>;
}

/**
 * A copy of `value` with {@link redactInvitationRefs} applied to every string inside it. The input is never written
 * to, so frozen, sealed, read-only and getter-only properties are safe (MWF-BACKEND-1Y), and it never throws: a
 * property whose getter throws is left out, and an object that cannot be inspected, or lies past the depth limit,
 * becomes `[redacted]`. Cycles and shared references are kept, pointing at the copies.
 *
 * Every object with enumerable keys comes back as a plain object, whatever its class; one with none (a Date, a Map)
 * and binary data come back as they are. So do not pass live objects whose methods are still needed.
 *
 * A string counts as named (AR2-12) when a key on its path names an invitation, at any depth (`extra.invitationId`,
 * `extra.pendingInvitation.claim.id`: the same rule as mobile's scrubber), or, in an array, when a sibling string
 * does (a console breadcrumb's `arguments: ['[Invitation] opened', <id>]`). Other keys of the same object keep their
 * ids.
 */
export function redactInvitationRefsDeep<T>(value: T): T {
  return redactValue(value, 0, { named: new WeakMap(), unnamed: new WeakMap() }, false) as T;
}

function redactValue(value: unknown, depth: number, clones: Clones, named: boolean): unknown {
  if (typeof value === 'string') return redactInvitationRefs(value, named);
  if (value === null || typeof value !== 'object') return value;
  const made = named ? clones.named : clones.unnamed;
  if (made.has(value)) return made.get(value);
  if (depth >= MAX_DEPTH) return UNREADABLE;
  try {
    if (ArrayBuffer.isView(value)) return value;
    return Array.isArray(value)
      ? redactArray(value, depth, clones, named)
      : redactObject(value as Record<string, unknown>, depth, clones, named);
  } catch {
    // A hostile object: a proxy whose traps throw, a revoked proxy.
    made.set(value, UNREADABLE);
    return UNREADABLE;
  }
}

function redactArray(value: unknown[], depth: number, clones: Clones, named: boolean): unknown[] {
  const out: unknown[] = [];
  (named ? clones.named : clones.unnamed).set(value, out);
  const items = Array.from(value);
  const siblingNames = named || items.some(item => typeof item === 'string' && NAMES_INVITATION.test(item));
  for (const item of items) out.push(redactValue(item, depth + 1, clones, siblingNames));
  return out;
}

function redactObject(value: Record<string, unknown>, depth: number, clones: Clones, named: boolean): unknown {
  const keys = Object.keys(value);
  if (keys.length === 0) return value;
  const out: Record<string, unknown> = {};
  (named ? clones.named : clones.unnamed).set(value, out);
  for (const key of keys) {
    let child: unknown;
    try {
      child = value[key];
    } catch {
      continue;
    }
    // Defined, not assigned: assigning a key called `__proto__` would set the copy's prototype.
    Object.defineProperty(out, key, {
      value: redactValue(child, depth + 1, clones, named || NAMES_INVITATION.test(key)),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}
