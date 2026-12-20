/**
 * Finding M2 (PR #701 security check): a failed request to /invitations/<id> sends the invitation id to Mixpanel.
 * An unclaimed invitation's id is its bearer secret (see services/__tests__/analytics.invitation.test.ts, which
 * covers a successful decline only). The response interceptor in lib/api.ts passes the request URL to trackError
 * at four places: an error response other than 401, a failed token refresh, an expired session, and a 401 with no
 * token provider.
 *
 * UNRUN. Written by reading only; never executed. Every test here is expected to FAIL on head f3ba52a9 and to PASS
 * once those four call sites send a route template (for example /invitations/:id) and not the URL.
 *
 * Asserts the safe behaviour: the "Error" event is still tracked, and nothing sent to Mixpanel holds the id.
 *
 * Fails today on the last line of each test: `expect(tracked()).not.toContain(INVITATION_ID)`.
 *
 * Run only this file (from the repository root):
 *   npm run test --workspace=mobile -- src/lib/__tests__/api.errorTracking.test.ts
 * Requires: Node and the mobile jest setup only. The real axios client runs with a stub adapter; no network.
 *
 * Not certain by reading:
 *   - that a rejected AxiosError from a custom adapter reaches the response interceptor with `error.response` and
 *     `error.config` set as built here (axios ^1.16; the first assertion of each test, that an "Error" event was
 *     tracked, fails if it does not);
 *   - that nothing in mobile/jest.setup.js replaces axios, lib/api or services/analytics (none was found), and that
 *     the real axios package loads under jest-expo (it is not in the preset's transformIgnorePatterns allow-list;
 *     the other tests of lib/api mock axios whole);
 *   - that jest.isolateModules gives each test its own copy of lib/api and of axios under jest-expo, with the
 *     Mixpanel mock still in place (no other mobile test isolates modules; if it does not, the "no token provider"
 *     test can meet a provider left by another test and take the null-refresh branch, which sends the same event).
 *
 * The Mixpanel mock is the one analytics.invitation.test.ts uses. Each test loads a fresh lib/api, so the module's
 * token provider (which cannot be unset) and the client's adapter never carry over from one test to the next. Both
 * SESSION_EXPIRED cases use /accept, a route the backend registers; the stub answers whatever the path.
 */
import type { AxiosAdapter } from 'axios';

const mockTrack = jest.fn();
jest.mock('../../services/mixpanel', () => ({ track: (...args: unknown[]) => mockTrack(...args) }));

type Api = typeof import('../api');

/** Synthetic, in the shape of a real invitation id (a version-7 UUID), so a fix that redacts UUIDs is recognised. */
const INVITATION_ID = '01938f4e-7c1a-7b2c-9d3e-4f5a6b7c8d9e';

/**
 * A fresh lib/api (no token provider yet) whose server answers every request with `status`. No network: the adapter
 * is the transport, and its error is built with the axios copy that this lib/api uses.
 */
const freshApiAnswering = (status: number): Api => {
  let api!: Api;
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AxiosError } = require('axios') as typeof import('axios');
    api = require('../api') as Api;
    /* eslint-enable @typescript-eslint/no-require-imports */
    const adapter: AxiosAdapter = async config => {
      throw new AxiosError(
        `Request failed with status code ${status}`,
        status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
        config,
        null,
        { status, statusText: String(status), headers: {}, config, data: {} },
      );
    };
    api.apiClient.defaults.adapter = adapter;
  });
  return api;
};

const tracked = (): string => JSON.stringify(mockTrack.mock.calls);

describe('API error tracking sends Mixpanel no invitation id (M2)', () => {
  beforeEach(() => {
    mockTrack.mockClear();
  });

  it('a 500 on reading an invitation', async () => {
    const api = freshApiAnswering(500);

    await expect(api.get(`/invitations/${INVITATION_ID}`)).rejects.toBeDefined();

    expect(mockTrack).toHaveBeenCalledWith('Error', expect.objectContaining({ error_type: 'api' }));
    expect(tracked()).not.toContain(INVITATION_ID);
  });

  it('a 401 with no token provider', async () => {
    const api = freshApiAnswering(401);
    expect(await api.getAuthToken()).toBeNull(); // no provider on this copy of the module

    await expect(api.post(`/invitations/${INVITATION_ID}/accept`)).rejects.toBeDefined();

    expect(mockTrack).toHaveBeenCalledWith('Error', expect.objectContaining({ error_code: 'SESSION_EXPIRED' }));
    expect(tracked()).not.toContain(INVITATION_ID);
  });

  it('a 401 when the token refresh fails', async () => {
    const api = freshApiAnswering(401);
    const getToken = jest.fn(async (options?: { forceRefresh?: boolean }): Promise<string | null> => {
      if (options?.forceRefresh) throw new Error('refresh failed');
      return null;
    });
    api.setTokenProvider({ getToken });

    await expect(api.post(`/invitations/${INVITATION_ID}/decline`)).rejects.toBeDefined();

    expect(getToken).toHaveBeenCalledWith({ forceRefresh: true });
    expect(mockTrack).toHaveBeenCalledWith('Error', expect.objectContaining({ error_code: 'TOKEN_REFRESH_FAILED' }));
    expect(tracked()).not.toContain(INVITATION_ID);
  });

  it('a 401 when the session has expired', async () => {
    const api = freshApiAnswering(401);
    const getToken = jest.fn(async (_options?: { forceRefresh?: boolean }): Promise<string | null> => null);
    const signOut = jest.fn(async () => undefined);
    api.setTokenProvider({ getToken, signOut });

    await expect(api.post(`/invitations/${INVITATION_ID}/accept`)).rejects.toBeDefined();

    // The provider's branch, not the no-provider one: the refresh was asked for and the sign-out ran.
    expect(getToken).toHaveBeenCalledWith({ forceRefresh: true });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(mockTrack).toHaveBeenCalledWith('Error', expect.objectContaining({ error_code: 'SESSION_EXPIRED' }));
    expect(tracked()).not.toContain(INVITATION_ID);
  });
});
