/**
 * chatListSelector.ts
 *
 * Pure utility function for interleaving chat messages with indicators.
 * This moves the indicator calculation logic out of UnifiedSessionScreen
 * into a testable, reusable function that operates on the React Query cache data.
 *
 * The Single Source of Truth principle:
 * - All indicators are derived from cache data (timestamps on invitation, compact, milestones)
 * - No local state needed for tracking when indicators should show
 * - If the app reloads, the same indicators will appear based on the data
 */

import { Stage, MessageRole, SessionStatus } from '@meet-without-fear/shared';
import type { ChatIndicatorType } from '../components/ChatIndicator';

// ============================================================================
// Types
// ============================================================================

/**
 * Message data as stored in React Query cache.
 */
export interface CacheMessage {
  id: string;
  sessionId: string;
  senderId: string | null;
  role: MessageRole;
  content: string;
  stage: Stage;
  timestamp: string;
}

/**
 * Indicator item to be interleaved with messages.
 */
export interface IndicatorItem {
  type: 'indicator';
  indicatorType: ChatIndicatorType;
  id: string;
  timestamp: string;
  /** Optional metadata for dynamic indicator text */
  metadata?: {
    /** Whether this content is from the current user (vs partner) */
    isFromMe?: boolean;
    /** Partner's display name (for "Context from {name}" text) */
    partnerName?: string;
    /** Whether the invitation has been accepted (so it was certainly sent) */
    isAccepted?: boolean;
  };
}

/**
 * Session data needed for computing indicators.
 * This should be derived from the React Query cache.
 */
export interface SessionIndicatorData {
  /** Whether current user is the inviter */
  isInviter: boolean;

  /** Session status */
  sessionStatus?: SessionStatus;

  /** Current user's ID (for determining message ownership) */
  currentUserId?: string;

  /** Partner's display name (for "Context from {name}" text) */
  partnerName?: string;

  /** Invitation data from cache */
  invitation?: {
    /** When the inviter confirmed the invitation message */
    messageConfirmedAt?: string | null;
    /** When the invitee accepted the invitation */
    acceptedAt?: string | null;
  };

  /** Compact data from cache */
  compact?: {
    /** Whether current user has signed the compact */
    mySigned?: boolean;
    /** When current user signed the compact */
    mySignedAt?: string | null;
  };

  /** Milestones data from cache */
  milestones?: {
    /** When current user started Stage 1 / Witness */
    witnessStartedAt?: string | null;
    /** When user confirmed they feel heard (Stage 1 completion) */
    feelHeardConfirmedAt?: string | null;
    /** When needs were identified (Stage 3) */
    needsIdentifiedAt?: string | null;
    /** When common ground was found (Stage 3) */
    commonGroundFoundAt?: string | null;
    /** When strategies were ready (Stage 4) */
    strategiesReadyAt?: string | null;
    /** When overlap was revealed (Stage 4) */
    overlapRevealedAt?: string | null;
    /** When agreement was reached (Stage 4) */
    agreementReachedAt?: string | null;
  };

  /** Session creation timestamp (fallback for compact indicator) */
  sessionCreatedAt?: string;

  /** When current user shared context via ReconcilerShareOffer (for self-indicator) */
  mySharedAt?: string | null;
}

// ============================================================================
// Pure Derivation Function
// ============================================================================

/**
 * Derives indicator items from session data.
 *
 * This is a pure function that computes which indicators should be shown
 * and at what timestamps, based entirely on the cached session data.
 *
 * Benefits:
 * - Testable: Pure function with no side effects
 * - Consistent: Same data always produces same indicators
 * - Reload-safe: Indicators persist across app reloads because they're derived from persisted data
 * - No local state: Eliminates the need for optimisticConfirmTimestamp, optimisticFeelHeardTimestamp, etc.
 *
 * @param data - Session data from React Query cache
 * @returns Array of indicator items with timestamps
 */
export function deriveIndicators(data: SessionIndicatorData): IndicatorItem[] {
  const items: IndicatorItem[] = [];

  const { isInviter, invitation, milestones } = data;

  // ---------------------------------------------------------------------------
  // Invitation Indicator (for inviters)
  // ---------------------------------------------------------------------------
  // Shown from messageConfirmedAt, when the invitation became shareable. The
  // share sheet never says whether it was sent, so it reads "ready" until the
  // partner accepts, which proves it was.
  if (isInviter && invitation?.messageConfirmedAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'invitation-sent',
      id: 'invitation-sent',
      timestamp: invitation.messageConfirmedAt,
      metadata: { isAccepted: !!invitation.acceptedAt },
    });
  }

  // ---------------------------------------------------------------------------
  // Invitation Accepted Indicator (for both)
  // ---------------------------------------------------------------------------
  // Shows when the invitee has accepted the invitation.
  // Uses the acceptedAt timestamp from the invitation cache.
  if (invitation?.acceptedAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'invitation-accepted',
      id: 'invitation-accepted',
      timestamp: invitation.acceptedAt,
      metadata: { isFromMe: !isInviter, partnerName: data.partnerName },
    });
  }

  // ---------------------------------------------------------------------------
  // Feel Heard Indicator (Stage 1 completion)
  // ---------------------------------------------------------------------------
  // Shows when the user has confirmed they feel heard.
  // Uses feelHeardConfirmedAt from milestones cache.
  if (milestones?.feelHeardConfirmedAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'feel-heard',
      id: 'feel-heard',
      timestamp: milestones.feelHeardConfirmedAt,
    });
  }

  // ---------------------------------------------------------------------------
  // Stage 3: What Matters Indicators
  // ---------------------------------------------------------------------------
  // Shows when needs have been identified
  if (milestones?.needsIdentifiedAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'needs-identified',
      id: 'needs-identified',
      timestamp: milestones.needsIdentifiedAt,
    });
  }

  // Shows when common ground has been found
  if (milestones?.commonGroundFoundAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'common-ground-found',
      id: 'common-ground-found',
      timestamp: milestones.commonGroundFoundAt,
    });
  }

  // ---------------------------------------------------------------------------
  // Stage 4: Strategic Repair Indicators
  // ---------------------------------------------------------------------------
  // Shows when strategies are ready for ranking
  if (milestones?.strategiesReadyAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'strategies-ready',
      id: 'strategies-ready',
      timestamp: milestones.strategiesReadyAt,
    });
  }

  // Shows when overlap has been revealed
  if (milestones?.overlapRevealedAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'overlap-revealed',
      id: 'overlap-revealed',
      timestamp: milestones.overlapRevealedAt,
    });
  }

  // Shows when agreement has been reached
  if (milestones?.agreementReachedAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'agreement-reached',
      id: 'agreement-reached',
      timestamp: milestones.agreementReachedAt,
    });
  }

  // ---------------------------------------------------------------------------
  // Context Shared (self) Indicator
  // ---------------------------------------------------------------------------
  // Shows when the current user shared context via ReconcilerShareOffer.
  // Derived from mySharedAt in empathy status cache (not from SHARED_CONTEXT messages,
  // since self-referential messages have been removed).
  if (data.mySharedAt) {
    items.push({
      type: 'indicator',
      indicatorType: 'context-shared',
      id: 'context-shared-self',
      timestamp: data.mySharedAt,
      metadata: {
        isFromMe: true,
        partnerName: data.partnerName,
      },
    });
  }

  return items;
}

/**
 * Derive the "empathy-validated" indicator (the green
 * "— {Partner} CONFIRMED YOUR UNDERSTANDING —" divider).
 *
 * This is a one-shot milestone: once the partner has validated the empathy
 * attempt, the divider should pin to the timestamp of that event and stay
 * there for the rest of the session.
 *
 * Critical: never fall back to `Date.now()` / `new Date()`. The caller invokes
 * this on every render of the message list (deps include `messages`), so a
 * "now" fallback would re-anchor the indicator on every turn and the divider
 * would visually slide just above the most-recent AI message each turn — the
 * exact bug this helper exists to prevent.
 *
 * @param status - Current status of the user's empathy attempt.
 * @param validatedAt - When the partner confirmed this attempt. Stable
 *   server timestamp; null if the attempt has not yet been validated.
 * @param partnerName - Display name to show in the indicator metadata.
 * @returns The indicator item, or null if it shouldn't be shown.
 */
export function deriveEmpathyValidatedIndicator(
  status: string | null,
  validatedAt: string | null,
  partnerName: string
): IndicatorItem | null {
  if (status !== 'VALIDATED') return null;
  if (!validatedAt) return null;
  return {
    type: 'indicator',
    indicatorType: 'empathy-validated',
    id: 'empathy-validated',
    timestamp: validatedAt,
    metadata: { partnerName },
  };
}

/**
 * Derive the "partner-empathy-confirmed" indicator (the green
 * "— YOU CONFIRMED {Partner}'S UNDERSTANDING —" divider).
 *
 * Inverse direction of `deriveEmpathyValidatedIndicator`: this one fires when
 * the CURRENT user confirmed their partner's empathy attempt as accurate.
 * Pinned to `validatedAt` (stable server timestamp) — same care as the other
 * indicator: never fall back to `Date.now()`, or it will visually drift on
 * every render.
 */
export function derivePartnerEmpathyConfirmedIndicator(
  validated: boolean,
  validatedAt: string | null,
  partnerName: string
): IndicatorItem | null {
  if (!validated) return null;
  if (!validatedAt) return null;
  return {
    type: 'indicator',
    indicatorType: 'partner-empathy-confirmed',
    id: 'partner-empathy-confirmed',
    timestamp: validatedAt,
    metadata: { partnerName },
  };
}

/**
 * Interleaves messages with indicator items, sorted by timestamp.
 *
 * The indicators are inserted at their appropriate positions based on timestamps,
 * so they appear in chronological order with the messages.
 *
 * SHARED_CONTEXT messages are converted to collapsed 'context-shared' indicators
 * that link to the Sharing Status screen.
 *
 * @param messages - Array of chat messages from React Query cache
 * @param sessionData - Session data for deriving indicators
 * @returns Combined array of messages and indicators, sorted by timestamp (newest first)
 */
export function interleaveIndicators(
  messages: CacheMessage[],
  sessionData: SessionIndicatorData
): (CacheMessage | IndicatorItem)[] {
  // Derive indicators from session data
  const indicators = deriveIndicators(sessionData);

  // Process SHARED_CONTEXT messages:
  // - Own messages: collapse to indicator pill only (user knows what they shared)
  // - Partner's messages: keep inline AND create indicator pill (visual chapter marker)
  const filteredMessages: CacheMessage[] = [];
  const sharedContextIndicators: IndicatorItem[] = [];

  for (const message of messages) {
    if (message.role === MessageRole.SHARED_CONTEXT) {
      const isFromMe = sessionData.currentUserId ? message.senderId === sessionData.currentUserId : false;

      // Always create indicator pill (visual separator / chapter marker)
      sharedContextIndicators.push({
        type: 'indicator',
        indicatorType: 'context-shared',
        id: `context-shared-${message.id}`,
        timestamp: message.timestamp,
        metadata: {
          isFromMe,
          partnerName: sessionData.partnerName,
        },
      });

      // Partner's SHARED_CONTEXT also kept as inline message so user can read content in chat
      if (!isFromMe) {
        filteredMessages.push(message);
      }
    } else {
      filteredMessages.push(message);
    }
  }

  // Combine filtered messages, derived indicators, and shared context indicators
  const combined: (CacheMessage | IndicatorItem)[] = [
    ...filteredMessages,
    ...indicators,
    ...sharedContextIndicators,
  ];

  // Sort by timestamp (newest first for inverted FlatList)
  combined.sort((a, b) => {
    const aTime = new Date(a.timestamp).getTime();
    const bTime = new Date(b.timestamp).getTime();

    // Primary sort: Time (newest first)
    if (bTime !== aTime) return bTime - aTime;

    // Secondary sort: Indicators sort after messages at the same timestamp.
    // In inverted FlatList, higher index = renders above, so indicators
    // appear above their corresponding inline messages (visual chapter marker).
    const aIsIndicator = 'type' in a && (a as IndicatorItem).type === 'indicator';
    const bIsIndicator = 'type' in b && (b as IndicatorItem).type === 'indicator';
    if (aIsIndicator !== bIsIndicator) return aIsIndicator ? 1 : -1;

    // Tertiary sort: ID (stable tie-breaker)
    return b.id.localeCompare(a.id);
  });

  return combined;
}

/**
 * Checks if the last message in the list is from the user.
 * Used to determine if typing indicator (ghost dots) should be shown.
 *
 * This replaces the waitingForAIResponse boolean state:
 * - If last message is from USER, we're waiting for AI response → show typing indicator
 * - If last message is from AI/SYSTEM, response has arrived → hide typing indicator
 *
 * @param messages - Array of messages (can be empty)
 * @returns true if waiting for AI response (last message is from user)
 */
export function isWaitingForAIResponse(messages: CacheMessage[]): boolean {
  if (messages.length === 0) return false;

  // Messages are sorted newest-first, so the first element is the latest message
  const lastMessage = messages[0];

  // If the last message is from the user, we're waiting for AI
  return lastMessage.role === MessageRole.USER;
}
