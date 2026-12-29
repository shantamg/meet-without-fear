/**
 * Profile Hooks for Meet Without Fear Mobile
 *
 * React Query hooks for user profile and push notifications.
 */

import {
  useQuery,
  useMutation,
  useQueryClient,
  UseQueryOptions,
  UseMutationOptions,
} from '@tanstack/react-query';
import { get, post, patch, del, ApiClientError } from '../lib/api';
import { applyActivityVisibility } from '../lib/ably';
import {
  GetMeResponse,
  UpdateProfileRequest,
  UpdateProfileResponse,
  UpdatePushTokenRequest,
  UpdatePushTokenResponse,
  AblyTokenResponse,
  GetPrivacyPreferencesResponse,
  UpdatePrivacyPreferencesRequest,
  UpdatePrivacyPreferencesResponse,
} from '@meet-without-fear/shared';

// ============================================================================
// Query Keys
// ============================================================================

export const profileKeys = {
  all: ['profile'] as const,
  me: () => [...profileKeys.all, 'me'] as const,
  ablyToken: () => [...profileKeys.all, 'ably'] as const,
  privacyPreferences: () => [...profileKeys.all, 'privacy-preferences'] as const,
};

// ============================================================================
// Get Current User Profile Hook
// ============================================================================

/**
 * Fetch the current authenticated user's profile.
 *
 * @param options - React Query options
 */
export function useProfile(
  options?: Omit<UseQueryOptions<GetMeResponse, ApiClientError>, 'queryKey' | 'queryFn'>
) {
  return useQuery({
    queryKey: profileKeys.me(),
    queryFn: async () => {
      return get<GetMeResponse>('/auth/me');
    },
    staleTime: 5 * 60_000, // 5 minutes - profile doesn't change often
    retry: (failureCount, error) => {
      // Don't retry auth errors
      if (error instanceof ApiClientError && error.isAuthError()) {
        return false;
      }
      return failureCount < 3;
    },
    ...options,
  });
}

// ============================================================================
// Update Profile Hook
// ============================================================================

/**
 * Update the current user's profile.
 */
export function useUpdateProfile(
  options?: Omit<
    UseMutationOptions<UpdateProfileResponse, ApiClientError, UpdateProfileRequest>,
    'mutationFn'
  >
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (request: UpdateProfileRequest) => {
      return patch<UpdateProfileResponse, UpdateProfileRequest>('/auth/me', request);
    },
    onSuccess: (data) => {
      // Update the cached profile
      queryClient.setQueryData<GetMeResponse>(profileKeys.me(), (old) => {
        if (!old) return old;
        return {
          ...old,
          user: data.user,
        };
      });
    },
    ...options,
  });
}

// ============================================================================
// Privacy Preferences Hooks
// ============================================================================

/**
 * Fetch current user's privacy preferences.
 */
export function usePrivacyPreferences(
  options?: Omit<UseQueryOptions<GetPrivacyPreferencesResponse, ApiClientError>, 'queryKey' | 'queryFn'>
) {
  return useQuery({
    queryKey: profileKeys.privacyPreferences(),
    queryFn: async () => {
      return get<GetPrivacyPreferencesResponse>('/auth/me/privacy-preferences');
    },
    staleTime: 5 * 60_000,
    ...options,
  });
}

/**
 * Update current user's privacy preferences.
 */
export function useUpdatePrivacyPreferences(
  options?: Omit<
    UseMutationOptions<UpdatePrivacyPreferencesResponse, ApiClientError, UpdatePrivacyPreferencesRequest>,
    'mutationFn'
  >
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (request: UpdatePrivacyPreferencesRequest) => {
      const response = await patch<UpdatePrivacyPreferencesResponse, UpdatePrivacyPreferencesRequest>(
        '/auth/me/privacy-preferences',
        request
      );
      if (request.showActivityStatus !== undefined) {
        try {
          await applyActivityVisibility(response.preferences.showActivityStatus);
        } catch (err) {
          // The setting is saved. The realtime client gets its new grants on the next token refresh.
          console.warn('[Privacy] Could not refresh realtime access:', err);
        }
      }
      return response;
    },
    onSuccess: (data) => {
      queryClient.setQueryData<GetPrivacyPreferencesResponse>(
        profileKeys.privacyPreferences(),
        data
      );
    },
    ...options,
  });
}

// ============================================================================
// Push Token Hooks
// ============================================================================

/**
 * Register or update push notification token.
 */
export function useUpdatePushToken(
  options?: Omit<
    UseMutationOptions<UpdatePushTokenResponse, ApiClientError, UpdatePushTokenRequest>,
    'mutationFn'
  >
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (request: UpdatePushTokenRequest) => {
      return post<UpdatePushTokenResponse, UpdatePushTokenRequest>(
        '/auth/push-token',
        request
      );
    },
    onSuccess: (data) => {
      // Update profile to reflect push notification status
      queryClient.setQueryData<GetMeResponse>(profileKeys.me(), (old) => {
        if (!old) return old;
        return {
          ...old,
          pushNotificationsEnabled: data.registered,
        };
      });
    },
    ...options,
  });
}

/**
 * Unregister push notification token.
 */
export function useUnregisterPushToken(
  options?: Omit<
    UseMutationOptions<{ unregistered: boolean }, ApiClientError, void>,
    'mutationFn'
  >
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      // Backend uses DELETE to unregister push token
      const result = await del<UpdatePushTokenResponse>('/auth/push-token');
      return { unregistered: !result.registered };
    },
    onSuccess: () => {
      // Update profile to reflect push notification status
      queryClient.setQueryData<GetMeResponse>(profileKeys.me(), (old) => {
        if (!old) return old;
        return {
          ...old,
          pushNotificationsEnabled: false,
        };
      });
    },
    ...options,
  });
}

// ============================================================================
// Ably Token Hook (for real-time messaging)
// ============================================================================

/**
 * Get an Ably token for real-time messaging.
 */
export function useAblyToken(
  options?: Omit<UseQueryOptions<AblyTokenResponse, ApiClientError>, 'queryKey' | 'queryFn'>
) {
  return useQuery({
    queryKey: profileKeys.ablyToken(),
    queryFn: async () => {
      return get<AblyTokenResponse>('/auth/ably-token');
    },
    staleTime: 50 * 60_000, // Token valid for ~1 hour, refresh early
    refetchInterval: 50 * 60_000, // Refetch before expiry
    ...options,
  });
}

// ============================================================================
// Account Actions
// ============================================================================

/** Response from delete account endpoint */
interface DeleteAccountApiResponse {
  success: boolean;
  summary: {
    sessionsAbandoned: number;
    partnersNotified: number;
    dataRecordsDeleted: number;
  };
}

/**
 * Delete the current user's account.
 * This is a destructive action that cannot be undone.
 */
export function useDeleteAccount(
  options?: Omit<
    UseMutationOptions<DeleteAccountApiResponse, ApiClientError, void>,
    'mutationFn'
  >
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      return del<DeleteAccountApiResponse>('/auth/me');
    },
    onSuccess: () => {
      // Clear all cached data
      queryClient.clear();
    },
    ...options,
  });
}

/**
 * Export user data (GDPR compliance).
 */
export function useExportData(
  options?: Omit<
    UseMutationOptions<{ exportUrl: string; expiresAt: string }, ApiClientError, void>,
    'mutationFn'
  >
) {
  return useMutation({
    mutationFn: async () => {
      return post<{ exportUrl: string; expiresAt: string }>('/me/export');
    },
    ...options,
  });
}
