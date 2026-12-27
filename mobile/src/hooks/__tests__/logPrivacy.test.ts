/**
 * Console arguments become Sentry breadcrumbs in production builds, so session
 * content must not be passed to console.* outside __DEV__ checks.
 */
import { QueryClient } from '@tanstack/react-query';
import { inspect } from 'util';
import * as api from '../../lib/api';
import { useFetchInitialMessage } from '../useMessages';
import { useConsentToShareEmpathy, useGenerateShareDraft } from '../useStages';

jest.mock('../../lib/api', () => ({
  get: jest.fn(),
  post: jest.fn(),
  ApiClientError: class ApiClientError extends Error {},
}));

jest.mock('../useAuth', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));

// These hooks only wrap useMutation, so hand back the options and run the
// callbacks directly; nothing needs rendering.
const mockQueryClient = new QueryClient();
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: unknown) => options,
}));

interface MutationCallbacks {
  mutationFn: (variables: unknown) => Promise<unknown>;
  onSuccess: (data: unknown, variables: unknown, context: unknown) => unknown;
}

const MARKER = 'zqx-private-words';
const message = { id: 'm1', sessionId: 's1', senderId: null, role: 'AI', content: MARKER, stage: 2, timestamp: '2026-01-01T00:00:00Z' };

afterEach(() => {
  jest.restoreAllMocks();
  mockQueryClient.clear();
});

it.each([
  ['initial message', useFetchInitialMessage, { sessionId: 's1' }, { message }],
  ['share draft', useGenerateShareDraft, { sessionId: 's1' }, { draft: MARKER }],
  [
    'shared empathy statement',
    useConsentToShareEmpathy,
    { sessionId: 's1', consent: true, draftContent: MARKER },
    { consented: true, status: 'HELD', empathyMessage: message, transitionMessage: message },
  ],
])('%s is not logged', async (_label, useHook, variables, response) => {
  (api.post as jest.Mock).mockResolvedValue(response);
  const logged: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args) => { logged.push(inspect(args, { depth: 8 })); });
  }

  const mutation = (useHook as unknown as () => MutationCallbacks)();
  const data = await mutation.mutationFn(variables);
  await mutation.onSuccess(data, variables, {});

  expect(logged).not.toEqual([]);
  expect(logged.join('\n')).not.toContain(MARKER);
});
