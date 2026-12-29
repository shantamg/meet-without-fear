/**
 * The AI's follow-up to the inviter once their invitation is out: it opens
 * Stage 1 in the inviter's own conversation ("while you wait, what's going on?").
 *
 * Written for POST /sessions/:id/invitation/confirm, in the inviter's own
 * request. Accepting also ends the inviter's stage 0 (reachInvitationSentOnAccept)
 * but runs as the invitee, who may not read the inviter's conversation — so a
 * partner who accepts first leaves the follow-up to the inviter's next confirm.
 * Every confirm may therefore ask for it; it is written at most once.
 */

import { MessageRole, Stage } from '@meet-without-fear/shared';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { updateContext } from '../lib/request-context';
import { getOrchestratedResponse, type FullAIContext } from './ai';
import { inviteeNamesISent } from './contacts';
import { getSessionSummary, updateSessionSummary } from './conversation-summarizer';
import { embedSessionContent } from './embedding';
import { createFacilitatorMessage, listConversationMessages, type StoredMessage } from './message-store';
import { toModelTurns } from './model-history';
import { publishMessageAIResponse, publishMessageError } from './realtime';

export interface InvitationFollowUpParams {
  sessionId: string;
  inviter: { id: string; name?: string | null };
  /** The inviter's MAIN conversation. */
  conversationId: string | null;
  invitationId: string;
  /** When the inviter reached `invitation_sent`: an AI line since then is the follow-up. */
  sentAt: Date;
  partnerJoined: boolean;
  topicFrame?: string | null;
}

async function hasHeardFromAiSince(conversationId: string, since: Date): Promise<boolean> {
  const row = await prisma.message.findFirst({
    where: { conversationId, role: 'AI', kind: 'CHAT', createdAt: { gte: since } },
    select: { seq: true },
  });
  return row !== null;
}

/** Holds the invitation row while it re-checks and writes, so of two confirms only the first writes. */
async function insertOnce(params: InvitationFollowUpParams, conversationId: string, content: string) {
  return prisma.$transaction(async (tx): Promise<StoredMessage | null> => {
    await tx.$queryRaw`SELECT id FROM invitation WHERE id = ${params.invitationId}::uuid FOR UPDATE`;
    if (await hasHeardFromAiSince(conversationId, params.sentAt)) return null;
    // The AI connection writes the row (its own transaction) while this one holds the lock.
    return createFacilitatorMessage({ conversationId, content });
  });
}

/** Written when the model fails or replies with nothing, so the inviter never meets a silent or blank turn. */
function fallbackFollowUp(partnerName: string | undefined, partnerJoined: boolean): string {
  const partner = partnerName || 'Your partner';
  return partnerJoined
    ? `${partner} has joined. What you say here stays private to you. What's been going on, from your side?`
    : `The invitation is ready, and ${partnerName || 'your partner'} can join whenever they get to it. In the meantime, what's been going on, from your side?`;
}

/** The model's follow-up; null when it replies with nothing. */
async function generate(
  params: InvitationFollowUpParams,
  conversationId: string,
  turnId: string,
  partnerName: string | undefined,
): Promise<string | null> {
  const { sessionId, inviter } = params;
  // The inviter's own conversation, summary-aware: only messages after the summary boundary.
  const boundary = (await getSessionSummary(sessionId, inviter.id))?.summary.newestMessageAt;
  const history = (
    await listConversationMessages({
      conversationId,
      limit: boundary ? 29 : 19,
      order: 'desc',
      newerThan: boundary,
    })
  )
    .slice()
    .reverse();
  const aiContext: FullAIContext = {
    sessionId,
    userId: inviter.id,
    turnId,
    userName: inviter.name || 'there',
    partnerName,
    partnerStatus: params.partnerJoined ? 'in_progress' : 'not_joined',
    stage: 1,
    turnCount: 0, // Starting fresh in Stage 1
    emotionalIntensity: 5,
    sessionDurationMinutes: 0,
    isFirstTurnInSession: false,
    isInvitationPhase: false,
    isStageTransition: true,
    previousStage: 0,
    topicFrame: params.topicFrame ?? undefined,
  };
  const result = await getOrchestratedResponse(
    [
      // AI-3: a partner's delivered item is quoted, in the user role (model-history.ts)
      ...toModelTurns(history, inviter.id),
      { role: 'user' as const, content: '[I just sent the invitation and am ready to continue.]' },
    ],
    aiContext,
  );
  return result.response?.trim() || null;
}

/**
 * Write the follow-up unless the inviter already has it, and deliver it over
 * Ably. Runs in the background of the confirm request: never throws; a failure
 * is told to the client, and the next confirm tries again.
 */
export async function writeInvitationFollowUp(params: InvitationFollowUpParams): Promise<void> {
  const { sessionId, inviter, conversationId } = params;
  try {
    if (!conversationId) throw new Error(`Participant (${sessionId}, ${inviter.id}) has no MAIN conversation`);
    if (await hasHeardFromAiSince(conversationId, params.sentAt)) return;

    // One turn id for this user action, used for cost attribution.
    const turnId = `${sessionId}-${inviter.id}-invitation-confirm`;
    updateContext({ turnId, sessionId, userId: inviter.id, seated: true });

    // The inviter's own name for the invitee (work-k5fk.38 H1: read through app.invitee_names_i_sent)
    const partnerName =
      (await inviteeNamesISent({ sessionIds: [sessionId] })).find(r => r.invitationId === params.invitationId)
        ?.inviteeName || undefined;
    const generated = await generate(params, conversationId, turnId, partnerName).catch((err: unknown) => {
      logger.error('[writeInvitationFollowUp] Generation failed; writing the fallback:', err);
      return null;
    });
    const content = generated ?? fallbackFollowUp(partnerName, params.partnerJoined);

    const message = await insertOnce(params, conversationId, content);
    if (!message) return;
    logger.info('[writeInvitationFollowUp] Wrote the follow-up:', message.id);

    await publishMessageAIResponse(sessionId, inviter.id, {
      id: message.id,
      seq: message.seq,
      sessionId,
      senderId: null,
      role: MessageRole.AI,
      content: message.content,
      stage: Stage.WITNESS,
      timestamp: message.createdAt.toISOString(),
    });

    // Summarize and embed (non-blocking)
    updateSessionSummary(sessionId, inviter.id, turnId)
      .then(() => embedSessionContent(sessionId, inviter.id, turnId))
      .catch((err: unknown) => logger.warn('[writeInvitationFollowUp] Failed to update summary/embedding:', err));
  } catch (err) {
    logger.error('[writeInvitationFollowUp] Failed:', err);
    await publishMessageError(sessionId, inviter.id, '', 'Failed to generate transition message', true).catch(() => {});
  }
}
