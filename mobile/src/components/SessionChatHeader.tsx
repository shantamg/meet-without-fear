/**
 * SessionChatHeader Component
 *
 * A minimal, chat-centric header for session screens.
 * Layout: [Back Arrow] - [Centered Partner Name + Status] - [Sharing Button + Brief Status]
 * No spinners - just clean, simple status display.
 * Designed to feel like a messaging app rather than a dashboard.
 */

import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ViewStyle,
} from 'react-native';
import { Menu, Share2 } from 'lucide-react-native';
import { ConnectionStatus } from '@meet-without-fear/shared';
import { createStyles } from '../theme/styled';
import { designFonts, useAppAppearance } from '../theme';
import { HeaderBackButton } from './HeaderBackButton';

// ============================================================================
// Types
// ============================================================================

export interface SessionChatHeaderProps {
  /** Partner's display name (nickname) */
  partnerName?: string | null;
  /** Whether the partner is currently online */
  partnerOnline?: boolean;
  /** false: the partner hides their activity; shown differently from offline */
  partnerShowsActivity?: boolean;
  /** Whether the partner is currently typing (ignored - no typing indicator in header) */
  partnerTyping?: boolean;
  /** Connection status to the server */
  connectionStatus?: ConnectionStatus;
  /** Brief status text to show on the right (e.g., "invited", "active", etc.) */
  briefStatus?: string;
  /** Hide the online/offline status row (e.g., during invitation crafting before partner exists) */
  hideOnlineStatus?: boolean;
  /** Callback when back button is pressed */
  onBackPress?: () => void;
  /** Icon to use for the left navigation action */
  leftActionIcon?: 'back' | 'menu';
  /** Optional callback when header center is pressed (e.g., to show session info) */
  onPress?: () => void;
  /** Optional callback when brief status is pressed (e.g., to show invitation options) */
  onBriefStatusPress?: () => void;
  /** Optional right-side icon action. Takes precedence over briefStatus. */
  rightAction?: {
    icon: 'share';
    accessibilityLabel: string;
    onPress: () => void;
    testID?: string;
  };
  /** Conversation topic to display below partner name */
  conversationTopic?: string | null;
  /** Custom container style */
  style?: ViewStyle;
  /** Test ID for testing */
  testID?: string;
}

// ============================================================================
// Sub-components
// ============================================================================

/**
 * Simple online/offline status indicator dot
 */
function StatusDot({
  isOnline,
  hidden = false,
  size = 8,
}: {
  isOnline: boolean;
  hidden?: boolean;
  size?: number;
}) {
  const { palette } = useAppAppearance();
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: hidden ? 'transparent' : isOnline ? palette.success : palette.textFaint,
        ...(hidden ? { borderWidth: 1.5, borderColor: palette.textMuted } : {}),
      }}
      {...(hidden ? { accessible: true, accessibilityLabel: 'Activity hidden' } : {})}
      testID="status-dot"
    />
  );
}

// ============================================================================
// Main Component
// ============================================================================

export function SessionChatHeader({
  partnerName,
  partnerOnline = false,
  partnerShowsActivity = true,
  partnerTyping: _partnerTyping = false, // Ignored - no typing indicator in header
  connectionStatus = ConnectionStatus.CONNECTED,
  briefStatus,
  hideOnlineStatus = false,
  onBackPress,
  leftActionIcon = 'back',
  onPress,
  onBriefStatusPress,
  rightAction,
  conversationTopic,
  style,
  testID = 'session-chat-header',
}: SessionChatHeaderProps) {
  const styles = useStyles();
  const { palette } = useAppAppearance();

  // Determine if partner is effectively online
  // If no partner (AI mode), always show as "online"
  const isOnline = !partnerName
    ? true
    : connectionStatus === ConnectionStatus.CONNECTED && partnerOnline && partnerShowsActivity;
  const activityHidden = !!partnerName && !partnerShowsActivity;

  // Get the online/offline text
  const getOnlineText = (): string => {
    if (!partnerName) {
      return 'online'; // AI is always online
    }
    if (activityHidden) {
      return 'Activity hidden';
    }
    return isOnline ? 'online' : 'offline';
  };

  const displayName = partnerName || 'Meet Without Fear';
  const leftActionLabel = leftActionIcon === 'menu' ? 'Open session drawer' : 'Go back';
  const headerTopic = conversationTopic?.trim();
  const rightActionTestID = rightAction?.testID ?? `${testID}-right-action`;

  // Center content - always partner name + status (whether tabs or not)
  const centerContent = (
    <View style={styles.centerSection}>
      <View style={styles.nameRow}>
        {!hideOnlineStatus && headerTopic && <StatusDot isOnline={isOnline} hidden={activityHidden} />}
        <Text
          style={styles.partnerName}
          numberOfLines={1}
          testID={`${testID}-partner-name`}
        >
          {displayName}
        </Text>
      </View>
      {headerTopic ? (
        <Text
          style={styles.topicText}
          numberOfLines={1}
          ellipsizeMode="tail"
          testID={`${testID}-conversation-topic`}
        >
          {headerTopic}
        </Text>
      ) : !hideOnlineStatus ? (
        <View style={styles.statusRow}>
          <StatusDot isOnline={isOnline} hidden={activityHidden} />
          <Text
            style={[styles.onlineText, isOnline && styles.onlineTextActive]}
            testID={`${testID}-online-status`}
          >
            {getOnlineText()}
          </Text>
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={[styles.container, style]} testID={testID}>
      {/* Left section: Back button */}
      <View style={styles.leftSection}>
        {onBackPress ? (
          leftActionIcon === 'menu' ? (
            <TouchableOpacity
              style={styles.backButton}
              onPress={onBackPress}
              accessibilityRole="button"
              accessibilityLabel={leftActionLabel}
              testID={`${testID}-back-button`}
            >
              <Menu color={palette.textMuted} size={24} />
            </TouchableOpacity>
          ) : (
            <HeaderBackButton
              onPress={onBackPress}
              accessibilityLabel={leftActionLabel}
              testID={`${testID}-back-button`}
            />
          )
        ) : (
          <View style={styles.backButtonSpacer} />
        )}
      </View>

      {/* Center section: Partner name + status (optionally tappable) */}
      {onPress ? (
        <TouchableOpacity
          style={styles.centerTouchable}
          onPress={onPress}
          activeOpacity={0.7}
          testID={`${testID}-center-touchable`}
        >
          {centerContent}
        </TouchableOpacity>
      ) : (
        centerContent
      )}

      {/* Right section: Activity menu icon or brief status */}
      <View style={styles.rightSection}>
        {rightAction ? (
          <TouchableOpacity
            style={styles.iconButton}
            onPress={rightAction.onPress}
            accessibilityRole="button"
            accessibilityLabel={rightAction.accessibilityLabel}
            testID={rightActionTestID}
            hitSlop={{ top: 8, right: 8, bottom: 8, left: 8 }}
          >
            {rightAction.icon === 'share' && <Share2 color={palette.textMuted} size={22} />}
          </TouchableOpacity>
        ) : briefStatus ? (
          onBriefStatusPress ? (
            <TouchableOpacity
              style={styles.briefStatusPill}
              onPress={onBriefStatusPress}
              activeOpacity={0.6}
              testID={`${testID}-brief-status-touchable`}
            >
              <Text
                style={styles.briefStatusText}
                numberOfLines={1}
                testID={`${testID}-brief-status`}
              >
                {briefStatus}
              </Text>
              <Text style={styles.briefStatusChevron}>›</Text>
            </TouchableOpacity>
          ) : (
            <Text
              style={styles.briefStatus}
              numberOfLines={1}
              testID={`${testID}-brief-status`}
            >
              {briefStatus}
            </Text>
          )
        ) : (
          <View style={styles.rightSpacer} />
        )}
      </View>
    </View>
  );
}

// ============================================================================
// Styles
// ============================================================================

const useStyles = () => {
  const { palette } = useAppAppearance();
  return createStyles((t) => ({
    container: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: t.spacing.md,
      paddingVertical: 10,
      backgroundColor: palette.bg,
      borderBottomWidth: 1,
      borderBottomColor: palette.border,
      minHeight: 60,
    },
    leftSection: {
      minWidth: 44,
      alignItems: 'flex-start',
    },
    backButton: {
      width: 36,
      height: 36,
      borderRadius: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    backButtonSpacer: {
      width: 32,
    },
    centerSection: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    centerTouchable: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rightSection: {
      minWidth: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: t.spacing.xs,
    },
    rightSpacer: {
      width: 32,
    },
    iconButton: {
      width: 36,
      height: 36,
      borderRadius: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    partnerName: {
      fontSize: 20,
      color: palette.text,
      textAlign: 'center',
      flexShrink: 1,
      minWidth: 0,
      fontFamily: designFonts.serif,
    },
    nameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 7,
      maxWidth: '100%',
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginTop: 2,
    },
    onlineText: {
      fontSize: t.typography.fontSize.sm,
      color: palette.textMuted,
    },
    onlineTextActive: {
      color: palette.success,
    },
    topicText: {
      fontSize: 10.5,
      color: palette.textMuted,
      textAlign: 'center' as const,
      marginTop: 1,
      fontFamily: designFonts.sans,
      maxWidth: '100%' as const,
    },
    briefStatus: {
      fontSize: t.typography.fontSize.sm,
      color: palette.textMuted,
      fontStyle: 'italic',
    },
    // Tappable pill style for brief status when it has an onPress handler
    briefStatusPill: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: t.spacing.sm,
      paddingVertical: t.spacing.xs,
      backgroundColor: palette.chipBg,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: palette.border,
      gap: 4,
    },
    briefStatusText: {
      fontSize: t.typography.fontSize.sm,
      color: palette.textMuted,
    },
    briefStatusChevron: {
      fontSize: 14,
      color: palette.textFaint,
      fontWeight: '600',
    },
  }));
};

// ============================================================================
// Exports
// ============================================================================

export default SessionChatHeader;
