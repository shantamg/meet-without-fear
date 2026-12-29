import { MessageRole, SessionStatus, Stage } from '@meet-without-fear/shared';
import { needsInvitationFollowUp, type InvitationFollowUpFacts } from '../invitationFollowUp';

const ACCEPTED = '2026-12-29T19:01:49.186Z';
const stuck: InvitationFollowUpFacts = {
  isInviter: true,
  sessionStatus: SessionStatus.ACTIVE,
  currentStage: Stage.WITNESS,
  acceptedAt: ACCEPTED,
  messagesLoaded: true,
  messages: [{ role: MessageRole.AI, timestamp: '2026-12-29T19:01:02.601Z' }],
};

describe('needsInvitationFollowUp', () => {
  it('is needed when the partner accepted and the inviter has heard nothing since', () => {
    expect(needsInvitationFollowUp(stuck)).toBe(true);
  });

  it.each<[string, Partial<InvitationFollowUpFacts>]>([
    ['the AI already followed up', { messages: [{ role: MessageRole.AI, timestamp: '2026-12-29T19:01:55.000Z' }] }],
    ['the inviter already carried on', { messages: [{ role: MessageRole.USER, timestamp: '2026-12-29T19:01:55.000Z' }] }],
    ['the partner has not accepted', { acceptedAt: null }],
    ['this user is the invitee', { isInviter: false }],
    ['the transcript has not loaded', { messagesLoaded: false }],
    ['the inviter is past the first stage', { currentStage: Stage.PERSPECTIVE_STRETCH }],
    ['the session is over', { sessionStatus: SessionStatus.RESOLVED }],
  ])('is not needed when %s', (_why, change) => {
    expect(needsInvitationFollowUp({ ...stuck, ...change })).toBe(false);
  });
});
