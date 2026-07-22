/**
 * Conformance tests: every session realtime event the backend publishes must
 * validate against the shared runtime contract.
 *
 * If a publisher adds an event or changes a payload without updating
 * `contracts/realtime.ts`, these tests fail — that is the point.
 */

import {
  SESSION_EVENT_DATA_SCHEMAS,
  SESSION_EVENT_NAMES,
  USER_EVENT_DATA_SCHEMAS,
  USER_EVENT_NAMES,
  MOBILE_ONLY_EVENT_NAMES,
  isKnownSessionEventName,
  parseSessionEvent,
  parseSessionEventData,
  parseUserEventData,
  sessionEventEnvelopeSchema,
} from '../realtime';
import {
  sessionEventFixtures,
  userEventFixtures,
  invalidSessionEventPayloads,
} from '../../testing/realtime-fixtures';

describe('session realtime contract', () => {
  describe('vocabulary coverage', () => {
    it('every event name in the union has a runtime schema', () => {
      for (const name of SESSION_EVENT_NAMES) {
        expect(SESSION_EVENT_DATA_SCHEMAS[name]).toBeDefined();
      }
    });

    it('the schema registry and the fixture set cover exactly the same events', () => {
      // This is the guard that makes adding an event without updating consumers
      // fail the build: a new SessionEventType member has no schema (compile
      // error in contracts/realtime.ts) and no fixture (this assertion).
      expect([...SESSION_EVENT_NAMES].sort()).toEqual(Object.keys(sessionEventFixtures).sort());
    });

    it('every user event name in the union has a runtime schema and a fixture', () => {
      expect([...USER_EVENT_NAMES].sort()).toEqual(Object.keys(userEventFixtures).sort());
      for (const name of USER_EVENT_NAMES) {
        expect(USER_EVENT_DATA_SCHEMAS[name]).toBeDefined();
      }
    });

    it('every event has at least one recorded publisher payload', () => {
      for (const [name, variants] of Object.entries(sessionEventFixtures)) {
        expect(variants.length).toBeGreaterThan(0);
        expect(`${name}`).toBeTruthy();
      }
    });
  });

  describe('recorded publisher payloads validate', () => {
    it.each(SESSION_EVENT_NAMES)('%s', (name) => {
      for (const [index, payload] of sessionEventFixtures[name].entries()) {
        const result = SESSION_EVENT_DATA_SCHEMAS[name].safeParse(payload);
        if (!result.success) {
          throw new Error(
            `${name} fixture #${index} failed validation: ${JSON.stringify(result.error.issues)}`
          );
        }
      }
    });

    it.each(USER_EVENT_NAMES)('user channel: %s', (name) => {
      for (const [index, payload] of userEventFixtures[name].entries()) {
        const parsed = parseUserEventData(name, payload);
        if (parsed === null) {
          throw new Error(`user event ${name} fixture #${index} failed validation`);
        }
      }
    });

    it('validation preserves unknown keys so no live field is stripped', () => {
      const parsed = parseSessionEventData('partner.activity', {
        sessionId: 'sess_1',
        timestamp: 1,
        activeAt: '2026-05-30T12:00:00.000Z',
        aFieldAddedByANewerBackend: { nested: true },
      });
      expect(parsed).not.toBeNull();
      expect(parsed).toHaveProperty('aFieldAddedByANewerBackend', { nested: true });
    });

    it('accepts the ISO-string timestamp that invitation.confirmed publishes', () => {
      const parsed = parseSessionEventData('invitation.confirmed', {
        sessionId: 'sess_1',
        timestamp: '2026-05-30T12:00:00.000Z',
        confirmedBy: 'user_beta',
      });
      expect(parsed?.timestamp).toBe('2026-05-30T12:00:00.000Z');
    });
  });

  describe('consumer boundary', () => {
    it('rejects only structurally impossible payloads', () => {
      for (const { label, payload } of invalidSessionEventPayloads) {
        const result = parseSessionEvent('partner.activity', payload);
        expect({ label, ok: result.ok }).toEqual({ label, ok: false });
      }
    });

    it('delivers unknown event names via the envelope fallback', () => {
      const result = parseSessionEvent('some.future.event', {
        sessionId: 'sess_1',
        timestamp: 1,
        anything: 'goes',
      });
      expect(result.ok).toBe(true);
      expect(result.ok && 'unknownEvent' in result && result.unknownEvent).toBe(true);
      expect(result.ok && result.data.anything).toBe('goes');
    });

    it('delivers the mobile-only legacy event names rather than dropping them', () => {
      for (const name of MOBILE_ONLY_EVENT_NAMES) {
        expect(isKnownSessionEventName(name)).toBe(false);
        const result = parseSessionEvent(name, { sessionId: 'sess_1', timestamp: 1 });
        expect({ name, ok: result.ok }).toEqual({ name, ok: true });
      }
    });

    it('drops an unknown event whose payload is not a valid envelope', () => {
      expect(parseSessionEvent('some.future.event', null).ok).toBe(false);
      expect(parseSessionEvent('some.future.event', { timestamp: 1 }).ok).toBe(false);
    });

    it('returns typed data for a known event', () => {
      const parsed = parseSessionEventData('message.error', {
        sessionId: 'sess_1',
        timestamp: 1,
        forUserId: 'user_alpha',
        userMessageId: 'msg_1',
        error: 'boom',
        canRetry: true,
      });
      expect(parsed?.forUserId).toBe('user_alpha');
      expect(parsed?.canRetry).toBe(true);
    });

    it('rejects a known field carrying the wrong primitive type', () => {
      expect(
        parseSessionEventData('message.error', {
          sessionId: 'sess_1',
          timestamp: 1,
          canRetry: 'yes',
        })
      ).toBeNull();
    });
  });

  describe('partner privacy', () => {
    /**
     * Several payloads are per-recipient. The contract must keep `forUserId`
     * typed as a string on every event that carries one, because the mobile
     * addressing filter duck-types it — a non-string would fail that check open.
     */
    const ADDRESSED_EVENTS = [
      'message.ai_response',
      'message.error',
      'empathy.share_suggestion',
      'empathy.context_shared',
      'empathy.revealed',
      'empathy.refining',
      'empathy.resubmitted',
      'empathy.status_updated',
      'notification.pending_action',
      'need.captured',
      'need.refined',
      'need.locked',
      'need.deleted',
      'session.needs_extracted',
      'partner.stage_completed',
    ] as const;

    it.each(ADDRESSED_EVENTS)('%s rejects a non-string forUserId', (name) => {
      const parsed = parseSessionEventData(name, {
        sessionId: 'sess_1',
        timestamp: 1,
        forUserId: { spoofed: true },
      });
      expect(parsed).toBeNull();
    });

    it('envelope schema keeps excludeUserId typed as a string', () => {
      expect(
        sessionEventEnvelopeSchema.safeParse({ sessionId: 's', excludeUserId: 42 }).success
      ).toBe(false);
    });
  });
});
