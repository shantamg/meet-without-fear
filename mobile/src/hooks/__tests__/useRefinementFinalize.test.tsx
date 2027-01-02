import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor, act } from '@testing-library/react-native';
import { post } from '../../lib/api';
import { useRefinementChat } from '../useRefinementChat';

jest.mock('../../lib/api', () => ({
  post: jest.fn(),
}));
jest.mock('../useStages', () => ({
  useRefineValidationFeedback: jest.fn(),
  useSaveValidationFeedbackDraft: jest.fn(),
}));

it('finalizes by sending only the offer id', async () => {
  (post as jest.Mock).mockResolvedValue({ status: 'shared', messageId: 'm1', sharedContent: 'Stored text' });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false, gcTime: Infinity } },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result, unmount } = await renderHook(() => useRefinementChat('session-1', 'offer-1', 'Initial text'), {
    wrapper,
  });
  await act(async () => {
    result.current.finalizeShare('Text from the tapped card');
  });
  await waitFor(() => expect(result.current.isFinalized).toBe(true));
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/sessions/session-1/reconciler/refinement/finalize', { offerId: 'offer-1' });
  await unmount();
  client.clear();
});
