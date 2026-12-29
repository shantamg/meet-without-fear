let mockVisible = false;
const mockCalls: string[] = [];
let mockAuthorizeFails = false;

jest.mock('ably', () => {
  class Realtime {
    auth: { authorize: () => Promise<void> };
    connection: any;
    channels: any;
    options: any;
    constructor(options: any) {
      this.options = options;
      const renew = () =>
        new Promise<void>((resolve, reject) => {
          this.options.authCallback({}, (err: unknown) => (err ? reject(new Error(String(err))) : resolve()));
        });
      this.auth = {
        authorize: async () => {
          mockCalls.push('refresh');
          if (mockAuthorizeFails) throw new Error('refresh failed');
          await renew();
        },
      };
      this.connection = {
        state: 'connected',
        on: (_event: unknown, cb?: () => void) => {
          if (cb) cb();
        },
        off: jest.fn(),
      };
      this.renew = renew;
    }
    renew: () => Promise<void>;
    close = jest.fn();
  }
  return { __esModule: true, default: { Realtime } };
});
jest.mock('../api', () => ({
  get: jest.fn(async () => ({
    token: { token: 't', issued: 1, expires: 2, capability: '{}', clientId: 'u' },
    showActivityStatus: mockVisible,
  })),
  getAuthToken: jest.fn(async () => 'auth'),
  isE2EAuthMode: jest.fn(() => false),
}));

import {
  applyActivityVisibility,
  disconnectAbly,
  getAblyClient,
  getAblyClientSync,
  registerAblyPresence,
} from '../ably';

describe('Ably presence and hidden activity', () => {
  beforeEach(() => {
    mockCalls.length = 0;
    mockAuthorizeFails = false;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    disconnectAbly();
    jest.restoreAllMocks();
  });

  const setup = async (visible: boolean) => {
    mockVisible = visible;
    const client: any = await getAblyClient();
    await client.renew();
    const channel: any = {
      presence: {
        enter: jest.fn(async () => {
          mockCalls.push('enter');
        }),
        leave: jest.fn(async () => {
          mockCalls.push('leave');
        }),
      },
    };
    return { channel, presence: registerAblyPresence(channel, () => 'Ada') };
  };

  it('does not enter or leave presence when the token says activity is hidden', async () => {
    const { presence } = await setup(false);
    await presence.enter();
    await presence.enter();
    await presence.leave();
    presence.unregister();
    expect(mockCalls).toEqual([]);
  });

  it('leaves presence before refreshing the token when hiding, and enters after refreshing when showing again', async () => {
    const { presence } = await setup(true);
    await presence.enter();
    mockVisible = false;
    await applyActivityVisibility(false);
    await presence.enter();
    mockVisible = true;
    await applyActivityVisibility(true);
    expect(mockCalls).toEqual(['enter', 'leave', 'refresh', 'refresh', 'enter']);
    expect(getAblyClientSync()).not.toBeNull();
  });

  it('stays hidden when hiding and the token refresh fails', async () => {
    const { presence } = await setup(true);
    await presence.enter();
    mockAuthorizeFails = true;
    await expect(applyActivityVisibility(false)).rejects.toThrow('refresh failed');
    await presence.enter();
    expect(mockCalls).toEqual(['enter', 'leave', 'refresh']);
  });
});
