/* globals beforeAll describe it expect jest */
const chance = require('chance').Chance();
const request = require('supertest');
const MockAdapter = require('axios-mock-adapter');

const METHODS = ['debug', 'error', 'info', 'log', 'warn'];

describe('debug log of outbound requests', () => {
  const testUtils = require('../../test/utils');
  const appKey = 'outboundlog';
  const userId = `test-user-${chance.guid()}`;
  const hint = 'desk';
  const url = 'https://booking.example.test/api';
  const { adminKey } = process.env;
  let app;
  let plugin;
  let userToken;

  beforeAll(async () => {
    const { createUserToken, doApiPost, ...setup } = await testUtils({ plugins: [appKey] });
    app = setup.app;
    [plugin] = setup.plugins;
    userToken = createUserToken(userId);
    await doApiPost({ url: '/user', token: adminKey, payload: { userId } });
    await doApiPost({
      url: `/${appKey}/${userId}`,
      token: userToken,
      payload: { tokenHint: hint, token: { apiKey: chance.guid() } },
    });
  });

  // Runs one bookings search whose plugin sends credentials, and returns the console output.
  const searchOutput = async debug => {
    const previousDebug = process.env.debug;
    if (debug) process.env.debug = debug;
    else delete process.env.debug;
    const logs = METHODS.map(method => jest.spyOn(console, method).mockImplementation(() => {}));
    const search = jest.spyOn(plugin, 'searchItineraries').mockImplementation(async ({ axios }) => {
      const mock = new MockAdapter(axios);
      mock.onPost().reply(200, {});
      await axios.post(`${url}?key=private-query`, '<Password>private-body</Password>', {
        headers: { Cookie: 'private-cookie' },
      });
      mock.restore();
      return { bookings: [] };
    });
    try {
      const response = await request(app).post(`/bookings/${appKey}/${userId}/${hint}/search`)
        .set('Authorization', `Bearer ${userToken}`).send({ bookingId: '1' });
      expect(response.status).toBe(200);
      expect(search).toHaveBeenCalledTimes(1);
      return logs.map(log => log.mock.calls.map(call => call.join(' ')).join('\n')).join('\n');
    } finally {
      search.mockRestore();
      logs.forEach(log => log.mockRestore());
      if (previousDebug === undefined) delete process.env.debug;
      else process.env.debug = previousDebug;
    }
  };

  it('names the request but never prints its credentials', async () => {
    const output = await searchOutput('true');
    expect(output).toContain(url);
    expect(output).not.toContain('private-');
  });

  it('logs nothing when debug is off', async () => {
    expect(await searchOutput()).not.toContain(url);
  });
});
