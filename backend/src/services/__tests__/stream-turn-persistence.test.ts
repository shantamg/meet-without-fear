/**
 * Unit tests for `stream-turn-persistence` — the message-row writes of a
 * streaming chat turn.
 *
 * These pin that a failed turn writes no AI message and cleans up after
 * itself, and that the Stage 3 gate short circuit only fires when gate state
 * actually justifies it.
 */

import {
  cleanupFailedStreamTurn,
  isReadyForStage3RevealText,
  resolveStage3GateTurn,
  saveAiTurnMessage,
} from '../stream-turn-persistence';
import { prisma } from '../../lib/prisma';
import { brainService } from '../brain-service';
import { publishMessageError } from '../realtime';
import { getPartnerUserId } from '../../utils/session';

jest.mock('../../lib/prisma');

jest.mock('../brain-service', () => ({
  brainService: { broadcastMessage: jest.fn() },
}));

jest.mock('../realtime', () => ({
  publishMessageError: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../utils/session', () => ({
  getPartnerUserId: jest.fn().mockResolvedValue('user-2'),
}));

const sessionId = 'session-1';
const userId = 'user-1';

describe('stream-turn-persistence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.message.create as jest.Mock).mockResolvedValue({ id: 'ai-message-1', content: 'saved' });
  });

  describe('isReadyForStage3RevealText', () => {
    it('recognises an affirmative reveal request', () => {
      expect(isReadyForStage3RevealText("I'm ready to see the needs lists")).toBe(true);
      expect(isReadyForStage3RevealText('We are ready for the side by side reveal')).toBe(true);
    });

    it('does not fire on a negated request', () => {
      expect(isReadyForStage3RevealText("I'm not ready to see the lists")).toBe(false);
      expect(isReadyForStage3RevealText("I don't want to show the needs yet")).toBe(false);
    });

    it('does not fire on bare readiness with no reveal object', () => {
      expect(isReadyForStage3RevealText("Yes, I'm ready")).toBe(false);
    });
  });

  describe('resolveStage3GateTurn', () => {
    beforeEach(() => {
      (prisma.stageProgress.findUnique as jest.Mock).mockResolvedValue({ gatesSatisfied: {} });
      (prisma.userVessel.findUnique as jest.Mock).mockResolvedValue({ identifiedNeeds: [] });
    });

    it('does not short circuit outside Stage 3', async () => {
      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 2,
        content: "I'm ready to see the lists",
      });

      expect(result).toBeNull();
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('does not short circuit when the message is not a reveal request', async () => {
      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 3,
        content: 'here is more about what happened',
      });

      expect(result).toBeNull();
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('falls through to the model when the user has no Stage 3 progress row', async () => {
      (prisma.stageProgress.findUnique as jest.Mock).mockResolvedValue(null);

      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 3,
        content: "I'm ready to see the lists",
      });

      expect(result).toBeNull();
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('asks for needs first when the user has none captured', async () => {
      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 3,
        content: "I'm ready to see the lists",
      });

      expect(result?.text).toContain('what matters most for you');
      expect(prisma.message.create).toHaveBeenCalledWith({
        data: {
          sessionId,
          senderId: null,
          forUserId: userId,
          role: 'AI',
          content: result?.text,
          stage: 3,
        },
      });
    });

    it('asks the user to confirm before sharing when needs are unconfirmed', async () => {
      (prisma.userVessel.findUnique as jest.Mock).mockResolvedValue({
        identifiedNeeds: [{ id: 'n1', confirmed: false }],
      });

      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 3,
        content: "I'm ready to see the lists",
      });

      expect(result?.text).toContain('confirm your needs');
    });

    it('withholds the partner list until the partner has shared theirs', async () => {
      (prisma.userVessel.findUnique as jest.Mock).mockResolvedValue({
        identifiedNeeds: [{ id: 'n1', confirmed: true }],
      });
      (prisma.stageProgress.findUnique as jest.Mock)
        .mockResolvedValueOnce({ gatesSatisfied: { needsShared: true, needsConfirmed: true } })
        .mockResolvedValueOnce({ gatesSatisfied: { needsShared: false } });

      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 3,
        content: "I'm ready to see the lists",
      });

      expect(result?.text).toContain("wait until your partner has shared");
    });

    it('reveals the side-by-side only once both sides have shared', async () => {
      (prisma.userVessel.findUnique as jest.Mock).mockResolvedValue({
        identifiedNeeds: [{ id: 'n1', confirmed: true }],
      });
      (prisma.stageProgress.findUnique as jest.Mock)
        .mockResolvedValueOnce({ gatesSatisfied: { needsShared: true, needsConfirmed: true } })
        .mockResolvedValueOnce({ gatesSatisfied: { needsShared: true } });

      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 3,
        content: "I'm ready to see the lists",
      });

      expect(result?.text).toContain('Both needs lists are ready');
    });

    it('does not reveal anything when there is no partner yet', async () => {
      (getPartnerUserId as jest.Mock).mockResolvedValue(null);
      (prisma.userVessel.findUnique as jest.Mock).mockResolvedValue({
        identifiedNeeds: [{ id: 'n1', confirmed: true }],
      });
      (prisma.stageProgress.findUnique as jest.Mock).mockResolvedValue({
        gatesSatisfied: { needsShared: true, needsConfirmed: true },
      });

      const result = await resolveStage3GateTurn({
        sessionId,
        userId,
        currentStage: 3,
        content: "I'm ready to see the lists",
      });

      expect(result?.text).toContain("wait until your partner has shared");
    });
  });

  describe('saveAiTurnMessage', () => {
    it('persists the response against the effective stage and broadcasts it', async () => {
      const message = await saveAiTurnMessage({
        requestId: 'req-1',
        sessionId,
        userId,
        accumulatedText: '  the reply  ',
        effectiveStage: 21,
        refiningNeedContext: null,
      });

      expect(prisma.message.create).toHaveBeenCalledWith({
        data: {
          sessionId,
          senderId: null,
          forUserId: userId,
          role: 'AI',
          content: 'the reply',
          stage: 21,
          refiningNeedId: null,
        },
      });
      expect(brainService.broadcastMessage).toHaveBeenCalledWith(message);
    });

    it('attributes the message to the need being refined', async () => {
      await saveAiTurnMessage({
        requestId: 'req-1',
        sessionId,
        userId,
        accumulatedText: 'reply',
        effectiveStage: 3,
        refiningNeedContext: { id: 'need-7', need: 'rest', category: 'WELLBEING' },
      });

      expect((prisma.message.create as jest.Mock).mock.calls[0][0].data.refiningNeedId).toBe('need-7');
    });

    /**
     * CHARACTERIZATION of a KNOWN PRE-EXISTING DEFECT — do not "fix" this test.
     *
     * When the client disconnects mid-stream, `runStreamTurnModel` stops
     * accumulating visible text, and whatever partial text it had is persisted
     * here as if it were a complete response. There is no truncation marker and
     * no completeness flag on the row, so a later reader cannot distinguish a
     * truncated turn from a short one. Pinned so the behaviour change is
     * visible when it is eventually fixed.
     */
    it('CHARACTERIZATION (known defect): persists a disconnect-truncated response as if complete', async () => {
      const truncated = 'I hear that you felt';

      await saveAiTurnMessage({
        requestId: 'req-1',
        sessionId,
        userId,
        accumulatedText: truncated,
        effectiveStage: 1,
        refiningNeedContext: null,
      });

      const written = (prisma.message.create as jest.Mock).mock.calls[0][0].data;
      expect(written.content).toBe(truncated);
      // No marker distinguishes this from a complete response.
      expect(written).not.toHaveProperty('truncated');
      expect(written).not.toHaveProperty('incomplete');
    });
  });

  describe('cleanupFailedStreamTurn', () => {
    it('deletes the user message and publishes a retryable error', async () => {
      await cleanupFailedStreamTurn({
        requestId: 'req-1',
        sessionId,
        userId,
        userMessageId: 'user-message-1',
      });

      expect(prisma.message.delete).toHaveBeenCalledWith({ where: { id: 'user-message-1' } });
      expect(publishMessageError).toHaveBeenCalledWith(
        sessionId,
        userId,
        'user-message-1',
        'Sorry, I had trouble generating a response. Please try again.',
        true
      );
    });

    it('writes no AI message while cleaning up', async () => {
      await cleanupFailedStreamTurn({
        requestId: 'req-1',
        sessionId,
        userId,
        userMessageId: 'user-message-1',
      });

      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('still publishes the error when the delete fails', async () => {
      (prisma.message.delete as jest.Mock).mockRejectedValue(new Error('row gone'));

      await expect(
        cleanupFailedStreamTurn({
          requestId: 'req-1',
          sessionId,
          userId,
          userMessageId: 'user-message-1',
        })
      ).resolves.toBeUndefined();

      expect(publishMessageError).toHaveBeenCalled();
    });

    it('does not throw when the Ably publish fails', async () => {
      (publishMessageError as jest.Mock).mockRejectedValue(new Error('ably down'));

      await expect(
        cleanupFailedStreamTurn({
          requestId: 'req-1',
          sessionId,
          userId,
          userMessageId: 'user-message-1',
        })
      ).resolves.toBeUndefined();
    });
  });
});
