import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { messageKeys, notificationKeys, sessionKeys, stageKeys } from '../../hooks/queryKeys';
import {
  getPersistedMessageRefreshQueryKeys,
  getStage2RealtimeInvalidationQueryKeys,
  getStage3RealtimeInvalidationQueryKeys,
  getStage4RealtimeInvalidationQueryKeys,
  refreshQueryKeys,
} from '../realtimeInvalidation';

describe('realtime invalidation key sets', () => {
  const sessionId = 'session-1';

  it('covers all persisted message refresh caches used by the active session screen', () => {
    expect(getPersistedMessageRefreshQueryKeys(sessionId)).toEqual([
      messageKeys.infinite(sessionId),
      messageKeys.list(sessionId),
      sessionKeys.state(sessionId),
    ]);
  });

  it('covers Stage 2 dependent state and message caches', () => {
    expect(getStage2RealtimeInvalidationQueryKeys(sessionId)).toEqual([
      stageKeys.empathyStatus(sessionId),
      stageKeys.partnerEmpathy(sessionId),
      stageKeys.empathyDraft(sessionId),
      stageKeys.progress(sessionId),
      messageKeys.infinite(sessionId),
      messageKeys.list(sessionId),
      sessionKeys.state(sessionId),
      stageKeys.pendingActions(sessionId),
      notificationKeys.badgeCount(),
    ]);
  });

  it('covers Stage 3 needs reveal, progress, session, and message caches', () => {
    expect(getStage3RealtimeInvalidationQueryKeys(sessionId)).toEqual([
      stageKeys.needs(sessionId),
      stageKeys.needsComparison(sessionId),
      stageKeys.progress(sessionId),
      messageKeys.infinite(sessionId),
      messageKeys.list(sessionId),
      sessionKeys.state(sessionId),
      stageKeys.pendingActions(sessionId),
      notificationKeys.badgeCount(),
    ]);
  });

  it('covers redesigned Stage 4, legacy strategy, agreement, progress, session, and message caches', () => {
    expect(getStage4RealtimeInvalidationQueryKeys(sessionId)).toEqual([
      stageKeys.stage4(sessionId),
      stageKeys.strategies(sessionId),
      stageKeys.strategiesReveal(sessionId),
      stageKeys.agreements(sessionId),
      stageKeys.progress(sessionId),
      messageKeys.infinite(sessionId),
      messageKeys.list(sessionId),
      sessionKeys.state(sessionId),
      stageKeys.pendingActions(sessionId),
      notificationKeys.badgeCount(),
    ]);
  });

  // Cache-first rule 7: while the viewer's own write to a proposal (share, remove, restore) is pending, a partner
  // event does not refetch the Stage 4 state over its optimistic update; the write's response carries the state.
  it('leaves the Stage 4 state alone while a proposal write is pending', () => {
    const keys = getStage4RealtimeInvalidationQueryKeys(sessionId, { stage4WritePending: true });
    expect(keys).not.toContainEqual(stageKeys.stage4(sessionId));
    expect(keys).toContainEqual(stageKeys.agreements(sessionId));
    expect(keys).toContainEqual(stageKeys.progress(sessionId));
  });
});

describe('refreshQueryKeys', () => {
  it('sends one request per key: those on screen, and the named ones even off screen', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const fetches: Record<string, number> = {};
    const unsubscribe: (() => void)[] = [];
    for (const name of ['shown', 'shownAndNamed', 'hidden', 'hiddenAndNamed']) {
      const observer = new QueryObserver(queryClient, {
        queryKey: [name],
        queryFn: () => (fetches[name] = (fetches[name] ?? 0) + 1),
      });
      const stop = observer.subscribe(() => undefined);
      await observer.refetch();
      if (name.startsWith('shown')) unsubscribe.push(stop);
      else stop();
      fetches[name] = 0;
    }

    refreshQueryKeys(queryClient, [['shown'], ['shownAndNamed'], ['hidden'], ['shown']], {
      refetchEvenInactive: [['shownAndNamed'], ['hiddenAndNamed']],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetches).toEqual({ shown: 1, shownAndNamed: 1, hidden: 0, hiddenAndNamed: 1 });
    expect(queryClient.getQueryState(['hidden'])?.isInvalidated).toBe(true);
    unsubscribe.forEach((stop) => stop());
    queryClient.clear();
  });
});
