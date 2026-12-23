/* globals beforeAll afterEach describe it expect jest */
const chance = require('chance').Chance();
const request = require('supertest');

describe('caller log', () => {
  const testUtils = require('../../test/utils');
  const appKey = 'callerlog';
  const userId = `test-user-${chance.guid()}`;
  const route = `/affiliate/${appKey}/${userId}/agents`;
  const payload = {
    credentials: { cookies: [{ name: 'session', value: 'private-session-value' }] },
    search: 'private-search-value',
  };
  const { adminKey } = process.env;
  let app;
  let userToken;

  // Returns the caller lines that one request writes to the console.
  const callerLines = async ({ token, headers = {} }) => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const req = request(app).post(`${route}?search=private-query-value`).set(headers);
      if (token) req.set('Authorization', `Bearer ${token}`);
      await req.send(payload);
      await global.sleep(20);
      return log.mock.calls.map(([line]) => line)
        .filter(line => typeof line === 'string' && line.startsWith('{"type":"caller"'));
    } finally {
      log.mockRestore();
    }
  };

  beforeAll(async () => {
    const { app: testApp, createUserToken, doApiPost } = await testUtils({ plugins: [appKey] });
    app = testApp;
    userToken = createUserToken(userId);
    await doApiPost({ url: '/user', token: adminKey, payload: { userId } });
    await doApiPost({
      url: `/${appKey}/${userId}`,
      token: userToken,
      payload: { tokenHint: 'desk', token: { apiKey: chance.guid() } },
    });
  });

  afterEach(() => { delete process.env.LOG_CALLERS; });

  it.each([undefined, 'false', '1'])('logs nothing when LOG_CALLERS is %s', async value => {
    if (value) process.env.LOG_CALLERS = value;
    expect(await callerLines({ token: userToken })).toEqual([]);
  });

  it.each([
    ['a user', () => userToken, {}, `user:${userId}`, false, 200],
    ['an admin', () => adminKey, {}, 'admin', false, 200],
    ['a background task', () => adminKey, { 'X-TI2-Session-Source': 'background' }, 'admin', true, 200],
    ['a user that sends the background header', () => userToken, { 'X-TI2-Session-Source': 'background' }, `user:${userId}`, false, 200],
    ['a caller without a token', () => undefined, {}, 'none', false, 401],
  ])('logs one line for %s', async (_name, token, headers, caller, background, status) => {
    process.env.LOG_CALLERS = 'true';
    const lines = await callerLines({ token: token(), headers });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      type: 'caller',
      requestId: expect.any(String),
      method: 'POST',
      operationId: 'getAffiliateAgents',
      app: appKey,
      caller,
      background,
      status,
      responseTimeInMs: expect.any(Number),
    });
    expect(lines[0]).not.toContain('private-');
    expect(lines[0]).not.toContain(adminKey);
    expect(lines[0]).not.toContain(userToken);
  });
});
