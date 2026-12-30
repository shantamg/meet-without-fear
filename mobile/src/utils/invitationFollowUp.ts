import { MessageRole, SessionStatus, Stage } from '@meet-without-fear/shared';

export interface InvitationFollowUpFacts {
  isInviter: boolean;
  sessionStatus?: SessionStatus;
  currentStage: Stage;
  /** When the partner accepted, if they have. */
  acceptedAt?: string | null;
  /** The transcript has loaded: an empty list means no messages, not "not yet known". */
  messagesLoaded: boolean;
  messages: readonly { role: MessageRole; timestamp: string }[];
}

/**
 * The partner accepted, but the inviter's chat has had nothing since: the AI's
 * follow-up is missing. It is written when the inviter's app confirms the
 * invitation, and a partner can accept before that (share sheet still open, or
 * the app closed from it). Asking for it again is safe: the server writes it once.
 */
export function needsInvitationFollowUp(facts: InvitationFollowUpFacts): boolean {
  const { isInviter, sessionStatus, currentStage, acceptedAt, messagesLoaded, messages } = facts;
  if (!isInviter || !acceptedAt || !messagesLoaded) return false;
  if (sessionStatus !== SessionStatus.ACTIVE || currentStage !== Stage.WITNESS) return false;
  const accepted = new Date(acceptedAt).getTime();
  return !messages.some(
    (m) =>
      (m.role === MessageRole.AI || m.role === MessageRole.USER) &&
      new Date(m.timestamp).getTime() >= accepted
  );
}
