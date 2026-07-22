import { MessageRole } from '@meet-without-fear/shared';
import {
  BubbleAnimationInput,
  ChatBubbleKind,
  classifyChatBubble,
  deriveBubbleAnimation,
  getSharedContentStatusText,
  getSharedFrameLabel,
  isSharedFrameKind,
} from '../bubble';

function animationInput(overrides: Partial<BubbleAnimationInput> = {}): BubbleAnimationInput {
  return {
    kind: 'ai',
    enableTypewriter: true,
    skipTypewriter: false,
    hasAnimated: false,
    hasStarted: false,
    isNextToAnimate: true,
    id: 'msg-1',
    ...overrides,
  };
}

describe('classifyChatBubble', () => {
  it.each([
    [MessageRole.USER, 'user'],
    [MessageRole.SYSTEM, 'system'],
    [MessageRole.EMPATHY_STATEMENT, 'empathy-statement'],
    ['SHARED_CONTEXT', 'shared-context'],
    ['VALIDATION_FEEDBACK', 'validation-feedback'],
    ['SHARE_SUGGESTION', 'share-suggestion'],
    [MessageRole.AI, 'ai'],
  ])('classifies %s as %s', (role, expected) => {
    expect(classifyChatBubble(role)).toBe(expected);
  });

  it('falls back to assistant prose for an unrecognised role', () => {
    // Only assistant prose uses the typewriter, so an unknown role must not
    // silently land in a branch that hides it.
    expect(classifyChatBubble('SOMETHING_NEW')).toBe('ai');
  });
});

describe('isSharedFrameKind', () => {
  it.each<[ChatBubbleKind, boolean]>([
    ['empathy-statement', true],
    ['shared-context', true],
    ['validation-feedback', true],
    ['user', false],
    ['system', false],
    ['share-suggestion', false],
    ['ai', false],
  ])('reports %s as %s', (kind, expected) => {
    expect(isSharedFrameKind(kind)).toBe(expected);
  });
});

describe('deriveBubbleAnimation', () => {
  it('types out a live assistant message whose turn it is', () => {
    const state = deriveBubbleAnimation(animationInput());

    expect(state.useTypewriter).toBe(true);
    expect(state.useFadeIn).toBe(false);
    expect(state.isWaitingForTurn).toBe(false);
  });

  it('never types out a user turn', () => {
    expect(deriveBubbleAnimation(animationInput({ kind: 'user' })).useTypewriter).toBe(false);
  });

  it('renders history instantly', () => {
    const state = deriveBubbleAnimation(animationInput({ skipTypewriter: true }));

    expect(state.useTypewriter).toBe(false);
    expect(state.useFadeIn).toBe(false);
    expect(state.isWaitingForTurn).toBe(false);
  });

  it('renders instantly when animation is disabled outright', () => {
    const state = deriveBubbleAnimation(animationInput({ enableTypewriter: false }));

    expect(state.useTypewriter).toBe(false);
    expect(state.isWaitingForTurn).toBe(false);
  });

  it('does not replay a message that already finished animating', () => {
    const state = deriveBubbleAnimation(animationInput({ hasAnimated: true }));

    expect(state.useTypewriter).toBe(false);
    expect(state.useFadeIn).toBe(false);
    expect(state.isFadeInActive).toBe(false);
    expect(state.isWaitingForTurn).toBe(false);
  });

  describe('fade-in kinds', () => {
    it.each<ChatBubbleKind>([
      'system',
      'empathy-statement',
      'shared-context',
      'validation-feedback',
      'share-suggestion',
    ])('fades in %s rather than typing it', (kind) => {
      const state = deriveBubbleAnimation(animationInput({ kind }));

      expect(state.useTypewriter).toBe(false);
      expect(state.useFadeIn).toBe(true);
      expect(state.isFadeInActive).toBe(true);
    });

    it('is eligible to fade but not yet running while waiting its turn', () => {
      const state = deriveBubbleAnimation(
        animationInput({ kind: 'system', isNextToAnimate: false })
      );

      expect(state.useFadeIn).toBe(true);
      expect(state.isFadeInActive).toBe(false);
    });
  });

  describe('waiting for a turn', () => {
    it('hides an animatable message that is not next', () => {
      const state = deriveBubbleAnimation(animationInput({ isNextToAnimate: false }));

      expect(state.isWaitingForTurn).toBe(true);
    });

    it('stops hiding it once it has begun animating', () => {
      const state = deriveBubbleAnimation(
        animationInput({ isNextToAnimate: false, hasStarted: true })
      );

      expect(state.isWaitingForTurn).toBe(false);
    });

    it('never hides a user turn', () => {
      const state = deriveBubbleAnimation(
        animationInput({ kind: 'user', isNextToAnimate: false })
      );

      expect(state.isWaitingForTurn).toBe(false);
    });

    it('never hides history', () => {
      const state = deriveBubbleAnimation(
        animationInput({ isNextToAnimate: false, skipTypewriter: true })
      );

      expect(state.isWaitingForTurn).toBe(false);
    });
  });

  describe('user entrance', () => {
    it('animates a turn still marked sending', () => {
      const state = deriveBubbleAnimation(
        animationInput({ kind: 'user', status: 'sending' })
      );

      expect(state.animateUserEntrance).toBe(true);
    });

    it('animates a turn still carrying an optimistic id', () => {
      const state = deriveBubbleAnimation(
        animationInput({ kind: 'user', id: 'optimistic-user-1' })
      );

      expect(state.animateUserEntrance).toBe(true);
    });

    it('does not animate a persisted turn', () => {
      const state = deriveBubbleAnimation(
        animationInput({ kind: 'user', id: 'server-uuid', status: 'sent' })
      );

      expect(state.animateUserEntrance).toBe(false);
    });

    it('does not animate a non-user turn even when it is sending', () => {
      const state = deriveBubbleAnimation(animationInput({ kind: 'ai', status: 'sending' }));

      expect(state.animateUserEntrance).toBe(false);
    });

    it('is suppressed when animation is disabled', () => {
      const state = deriveBubbleAnimation(
        animationInput({ kind: 'user', status: 'sending', enableTypewriter: false })
      );

      expect(state.animateUserEntrance).toBe(false);
    });

    it('is not suppressed by skipTypewriter', () => {
      // History still slides its own turn in; only the reveal is skipped.
      const state = deriveBubbleAnimation(
        animationInput({ kind: 'user', status: 'sending', skipTypewriter: true })
      );

      expect(state.animateUserEntrance).toBe(true);
    });
  });
});

describe('getSharedFrameLabel', () => {
  it.each([
    ['empathy-statement', 'received', 'Sam', 'Empathy from Sam'],
    ['empathy-statement', 'received', undefined, 'Empathy from your partner'],
    ['empathy-statement', 'sent', 'Sam', 'Empathy shared with Sam'],
    ['empathy-statement', 'sent', undefined, 'Empathy shared'],
    ['validation-feedback', 'received', 'Sam', 'Feedback from Sam'],
    ['validation-feedback', 'sent', undefined, 'Feedback from your partner'],
    ['shared-context', 'sent', 'Sam', 'Context shared with Sam'],
    ['shared-context', 'sent', undefined, 'Context shared'],
    ['shared-context', 'received', 'Sam', 'Context from Sam'],
    ['shared-context', 'received', undefined, 'Context from your partner'],
  ] as const)('labels %s/%s with partner %s', (kind, direction, partnerName, expected) => {
    expect(getSharedFrameLabel({ kind, direction, partnerName })).toBe(expected);
  });

  it('ignores direction for validation feedback, which is always inbound', () => {
    expect(getSharedFrameLabel({ kind: 'validation-feedback', direction: 'sent' })).toBe(
      getSharedFrameLabel({ kind: 'validation-feedback', direction: 'received' })
    );
  });

  it('treats an empty partner name as unknown', () => {
    expect(getSharedFrameLabel({ kind: 'shared-context', direction: 'sent', partnerName: '' }))
      .toBe('Context shared');
  });
});

describe('getSharedContentStatusText', () => {
  it.each([
    ['sending', 'Sending...'],
    ['pending', 'Submitted for review'],
    ['delivered', 'Delivered'],
    ['seen', '✓ Seen'],
    ['superseded', 'Updated version below'],
  ] as const)('renders %s as "%s"', (status, expected) => {
    expect(getSharedContentStatusText(status)).toBe(expected);
  });

  it('falls back to the review copy for an unknown status', () => {
    expect(getSharedContentStatusText(undefined)).toBe('Submitted for review');
  });
});
