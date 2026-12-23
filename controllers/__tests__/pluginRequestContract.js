/* globals beforeAll describe expect it jest */
const request = require('supertest');
const testUtils = require('../../test/utils');

// What Ti2 tells a plugin about a request, and what a plugin can show in an error.
describe('plugin request contract', () => {
  const appName = 'sessionapp';
  const hint = 'primary';
  let app;
  let createUserToken;
  let plugin;
  let userId;

  beforeAll(async () => {
    const utils = await testUtils({ plugins: [appName] });
    ({ app, createUserToken } = utils);
    plugin = utils.plugins.find(item => item.name === appName);
    ({ userId } = await utils.appSetup({ appName, tokenHint: hint }));
  });

  describe('backgroundTask', () => {
    const search = token => request(app)
      .post(`/bookings/${appName}/${userId}/${hint}/search`)
      .set('Authorization', `Bearer ${token}`);

    it.each([
      ['user token with the background header', () => createUserToken(userId), 'background', false],
      ['admin token without the header', () => process.env.adminKey, null, false],
      ['admin token with the background header', () => process.env.adminKey, 'background', true],
    ])('%s', async (_label, token, header, expected) => {
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));
      const req = search(token());
      if (header) req.set('X-TI2-Session-Source', header);
      await req.send({ bookingId: 'BK-1', backgroundTask: true }).expect(200);

      expect(plugin.searchItineraries.mock.calls[0][0].backgroundTask).toBe(expected);
    });

    it('is also sent to getAffiliateAgents', async () => {
      plugin.getAffiliateAgents = jest.fn(async () => ({ agents: [] }));
      await request(app)
        .post(`/affiliate/${appName}/${userId}/${hint}/agents`)
        .set('Authorization', `Bearer ${process.env.adminKey}`)
        .set('X-TI2-Session-Source', 'background')
        .send({})
        .expect(200);

      expect(plugin.getAffiliateAgents.mock.calls[0][0].backgroundTask).toBe(true);
    });
  });

  it('adds publicDetails of a plugin error to the response', async () => {
    plugin.searchItineraries = jest.fn(async () => {
      throw Object.assign(new Error('Sign in first.'), {
        status: 428, publicDetails: { code: 'signInRequired' }, internal: 'not shown',
      });
    });
    const res = await request(app)
      .post(`/bookings/${appName}/${userId}/${hint}/search`)
      .set('Authorization', `Bearer ${createUserToken(userId)}`)
      .send({ bookingId: 'BK-1' });

    expect(res.status).toBe(428);
    expect(res.body).toEqual({ message: 'Sign in first.', code: 'signInRequired' });
  });

  it('keeps body credentials out of request events and passes them to the plugin', async () => {
    const events = [];
    const capture = event => events.push(JSON.stringify(event));
    plugin.events.on('request.start', capture);
    plugin.events.on('request.end', capture);
    plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));
    const credentials = { cookies: [{ name: 'session', value: 'secret-cookie' }] };
    try {
      await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/search`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ bookingId: 'BK-1', credentials })
        .expect(200);
    } finally {
      plugin.events.off('request.start', capture);
      plugin.events.off('request.end', capture);
    }
    expect(plugin.searchItineraries.mock.calls[0][0].payload.credentials).toEqual(credentials);
    expect(events.length).toBeGreaterThan(0);
    expect(events.join()).toContain('BK-1');
    expect(events.join()).not.toContain('secret-cookie');
  });

  describe('jobRun limits', () => {
    it('rejects undeclared, internal, unknown-plugin and type-override jobRun calls', async () => {
      const jobRun = (name, payload) => request(app)
        .post(`/${name}/${userId}/${hint}/jobRun`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ payload });

      expect((await jobRun(appName, { method: 'searchItineraries', payload: { bookingId: 'BK-1' } })).status)
        .toBe(403);
      expect((await jobRun(appName, { method: '_makeRequest', payload: {} })).status).toBe(403);
      expect((await jobRun('unknown-app', { method: 'dailyReport' })).status).toBe(404);
      expect((await jobRun(appName, {
        method: 'dailyReport',
        payload: {
          methodName: '$bookingsProductSearchInternal',
          args: {
            appKey: appName, userId, hint, payload: { forceRefresh: true },
          },
        },
      })).status).toBe(403);
      expect((await jobRun(appName, { type: 'api', method: 'dailyReport' })).status).toBe(403);
    });
  });
});
