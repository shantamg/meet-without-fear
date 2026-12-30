import { minimalSentryEvent } from '../minimal-sentry-event';

describe('minimalSentryEvent', () => {
  it('keeps the ids, the error class and the stack location, and nothing that can hold user content', () => {
    const out = minimalSentryEvent({
      event_id: 'e1',
      level: 'error',
      message: 'secret',
      transaction: 'GET /secret',
      extra: { a: 'secret' },
      user: { email: 'secret' },
      request: { url: '/secret' },
      breadcrumbs: [{ message: 'secret' }],
      contexts: { trace: { trace_id: 't', span_id: 's', data: { url: 'secret' } }, other: 'secret' },
      exception: {
        values: [
          {
            type: 'TypeError',
            value: 'secret',
            stacktrace: { frames: [{ filename: '/app/a.js?q=secret', lineno: 3, vars: { a: 'secret' } }] },
          },
        ],
      },
    });
    expect(out).toEqual({
      event_id: 'e1',
      level: 'error',
      tags: { scrub_failed: 'true' },
      contexts: { trace: { trace_id: 't', span_id: 's' } },
      exception: { values: [{ type: 'TypeError', stacktrace: { frames: [{ filename: '/app/a.js', lineno: 3 }] } }] },
    });
  });

  it('gives a transaction a placeholder name and no spans', () => {
    expect(minimalSentryEvent({ type: 'transaction', transaction: 'GET /secret', spans: [{ op: 'x' }] })).toEqual({
      type: 'transaction',
      transaction: '[scrub failed]',
      spans: [],
      tags: { scrub_failed: 'true' },
    });
  });

  it('never throws: unreadable fields are left out, an unreadable list drops the event', () => {
    const throwing = {
      event_id: 'e1',
      get level(): string {
        throw new Error('no');
      },
    };
    expect(minimalSentryEvent(throwing)).toEqual({ event_id: 'e1', tags: { scrub_failed: 'true' } });
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();
    expect(minimalSentryEvent({ exception: { values: proxy } })).toBeNull();
  });
});
