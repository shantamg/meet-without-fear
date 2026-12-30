import { redactInvitationRefs, redactInvitationRefsDeep } from '../redact-invitation';

/**
 * AR1-10 (review 2026-12-10): until it is claimed, an invitation's id is its bearer secret (M20). Sentry records it
 * from request URLs, span attributes, network and console breadcrumbs; these redact it there.
 */
const ID = '01938c5e-7f2a-7b3c-9d4e-5f6a7b8c9d0e';

describe('redactInvitationRefs', () => {
  it.each([
    [`GET /api/v1/invitations/${ID}`, 'GET /api/v1/invitations/:id'],
    [
      `https://api.example.com/api/v1/invitations/${ID}/accept?x=1`,
      'https://api.example.com/api/v1/invitations/:id/accept?x=1',
    ],
    [`https://meetwithoutfear.com/invitation/${ID}`, 'https://meetwithoutfear.com/invitation/:id'],
    [`meetwithoutfear://invitation/${ID}`, 'meetwithoutfear://invitation/:id'],
    [`[Invitation] Received invitation: ${ID}`, '[Invitation] Received invitation: :id'],
    [`Invitation ${ID.toUpperCase()} not found`, 'Invitation :id not found'],
  ])('%s', (text, expected) => {
    expect(redactInvitationRefs(text)).toBe(expected);
  });

  it('keeps fixed route words after a singular /invitation/ (AR2-12)', () => {
    expect(redactInvitationRefs('/api/v1/sessions/s-1/invitation/confirm')).toBe(
      '/api/v1/sessions/s-1/invitation/confirm',
    );
  });

  it('leaves ids alone in text that does not mention an invitation', () => {
    expect(redactInvitationRefs(`GET /api/v1/sessions/${ID}/state`)).toBe(`GET /api/v1/sessions/${ID}/state`);
  });
});

describe('redactInvitationRefsDeep', () => {
  it('redacts every string in a copy of an event-shaped object, and survives cycles', () => {
    const event: Record<string, unknown> = {
      transaction: `GET /api/v1/invitations/${ID}`,
      breadcrumbs: [{ category: 'xhr', data: { url: `https://api/v1/invitations/${ID}`, status_code: 200 } }],
      spans: [
        {
          description: `GET https://api/v1/invitations/${ID}`,
          data: { 'url.full': `https://api/v1/invitations/${ID}` },
        },
      ],
      count: 3,
    };
    event.self = event;
    const out = redactInvitationRefsDeep(event);
    expect(JSON.stringify({ ...out, self: undefined })).not.toContain(ID);
    expect(out.count).toBe(3);
    expect(out.self).toBe(out);
    // The input is left as it was.
    expect(event.transaction).toBe(`GET /api/v1/invitations/${ID}`);
  });
});

// AR2-12 (review 2026-12-10): an id alone in its own value is an invitation id when its key, or a sibling value,
// names an invitation — `extra.invitationId`, or a console breadcrumb's `data.arguments`.
describe('redactInvitationRefsDeep: an id named by its key or a sibling (AR2-12)', () => {
  it('redacts an id under a key that names an invitation', () => {
    const extra = { invitationId: ID, sessionId: ID };
    const out = redactInvitationRefsDeep(extra);
    expect(out.invitationId).toBe(':id');
    expect(out.sessionId).toBe(ID);
  });

  it('redacts an id next to an argument that names an invitation', () => {
    const crumb = { category: 'console', data: { arguments: ['[Invitation] opened', ID] } };
    const out = redactInvitationRefsDeep(crumb);
    expect(out.data.arguments).toEqual(['[Invitation] opened', ':id']);
  });

  it('leaves ids elsewhere in the event alone', () => {
    const event = { extra: { sessionId: ID }, breadcrumbs: [{ data: { arguments: ['[Invitation] opened', 'x'] } }] };
    const out = redactInvitationRefsDeep(event);
    expect(out.extra.sessionId).toBe(ID);
  });

  // Round 2 (the same rule as mobile's scrubber): every UUID at any depth under a key that names an invitation.
  it('redacts every UUID under a key naming an invitation, at any depth', () => {
    const event = {
      extra: {
        pendingInvitation: { claim: { id: ID, list: [ID, { ref: `see ${ID}` }] } },
        invitation_ids: [ID],
        sessionId: ID,
      },
    };
    const out = redactInvitationRefsDeep(event);
    expect(out.extra.pendingInvitation).toEqual({ claim: { id: ':id', list: [':id', { ref: 'see :id' }] } });
    expect(out.extra.invitation_ids).toEqual([':id']);
    expect(out.extra.sessionId).toBe(ID);
  });
});

// MWF-BACKEND-1Y: a Sentry transaction reaches the SDK's promise buffer, whose `$` has only a getter.
describe('redactInvitationRefsDeep: objects that cannot be written to or read', () => {
  const PATH = `/invitations/${ID}`;

  it('redacts what a getter-only $ property returns, without assigning to it', () => {
    const buffer = {
      get $() {
        return [PATH];
      },
      url: PATH,
    };
    expect(redactInvitationRefsDeep({ buffer })).toEqual({
      buffer: { $: ['/invitations/:id'], url: '/invitations/:id' },
    });
  });

  it.each([
    ['frozen', Object.freeze],
    ['sealed', Object.seal],
  ])('redacts a %s object and array', (_name, lock) => {
    const value = lock({ url: PATH, nested: lock({ list: lock([PATH, lock({ invitationId: ID })]) }) });
    expect(redactInvitationRefsDeep(value)).toEqual({
      url: '/invitations/:id',
      nested: { list: ['/invitations/:id', { invitationId: ':id' }] },
    });
  });

  it('redacts a non-writable property', () => {
    const value = Object.defineProperty({}, 'url', { value: PATH, enumerable: true, writable: false });
    expect(redactInvitationRefsDeep(value)).toEqual({ url: '/invitations/:id' });
  });

  it('leaves out a property whose getter throws, and replaces an object that cannot be inspected', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const value = {
      get broken(): string {
        throw new Error('no');
      },
      proxy,
      url: PATH,
    };
    expect(redactInvitationRefsDeep(value)).toEqual({ proxy: '[redacted]', url: '/invitations/:id' });
  });

  it('redacts the fields of a class instance and leaves dates and binary data as they are', () => {
    class Holder {
      url = PATH;
    }
    const at = new Date(0);
    const bytes = new Uint8Array([1, 2]);
    const out = redactInvitationRefsDeep({ holder: new Holder(), at, bytes });
    expect(out.holder).toEqual({ url: '/invitations/:id' });
    expect(out.at).toBe(at);
    expect(out.bytes).toBe(bytes);
  });

  it('redacts an object shared by an unnamed and an invitation-named key for each', () => {
    const shared = { id: ID };
    expect(redactInvitationRefsDeep({ session: shared, invitation: shared })).toEqual({
      session: { id: ID },
      invitation: { id: ':id' },
    });
  });

  it('returns nothing unredacted from past the depth limit', () => {
    let value: Record<string, unknown> = { url: PATH };
    for (let i = 0; i < 40; i++) value = { child: value };
    expect(JSON.stringify(redactInvitationRefsDeep(value))).not.toContain(ID);
  });
});
