/* globals beforeAll describe expect it jest */
const request = require('supertest');
const testUtils = require('../../test/utils');

// Session gating and safe upstream error classification on booking and product routes.
describe('background session gating and safe error diagnostics', () => {
  const appName = 'tourplannx';
  const hint = 'primary';
  let app;
  let createUserToken;
  let plugin;
  let userId;

  beforeAll(async () => {
    const utils = await testUtils({ plugins: [appName] });
    ({ app, createUserToken } = utils);
    plugin = utils.plugins.find(item => item.name === appName);
    plugin.capabilities = { weeklyProductCatalogSync: true };
    ({ userId } = await utils.appSetup({ appName, tokenHint: hint }));
  });

  describe('bookingsSearch background session opt-in', () => {
    const route = () => `/bookings/${appName}/${userId}/${hint}/search`;

    it('strips allowCachedSession for user-authenticated requests even with the background header', async () => {
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));

      const res = await request(app)
        .post(route())
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .set('X-TI2-Session-Source', 'background')
        .send({ bookingId: 'BK-1', allowCachedSession: true });

      expect(res.status).toBe(200);
      expect(plugin.searchItineraries).toHaveBeenCalledTimes(1);
      const [{ payload }] = plugin.searchItineraries.mock.calls[0];
      expect(payload.allowCachedSession).toBeUndefined();
    });

    it('does not enable allowCachedSession for admin requests without the background header', async () => {
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));

      const res = await request(app)
        .post(route())
        .set('Authorization', `Bearer ${process.env.adminKey}`)
        .send({ bookingId: 'BK-1', allowCachedSession: true });

      expect(res.status).toBe(200);
      const [{ payload }] = plugin.searchItineraries.mock.calls[0];
      expect(payload.allowCachedSession).toBeUndefined();
    });

    it('enables allowCachedSession only for admin requests carrying X-TI2-Session-Source: background', async () => {
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));

      const res = await request(app)
        .post(route())
        .set('Authorization', `Bearer ${process.env.adminKey}`)
        .set('X-TI2-Session-Source', 'background')
        .send({ bookingId: 'BK-1' });

      expect(res.status).toBe(200);
      const [{ payload }] = plugin.searchItineraries.mock.calls[0];
      expect(payload.allowCachedSession).toBe(true);
    });

    it('redacts credential Axios errors and returns safe code and requestId', async () => {
      plugin.searchItineraries = jest.fn(async () => {
        const err = new Error('Request failed with status code 500');
        err.isAxiosError = true;
        err.config = { headers: { Cookie: 'TPT=secret-cookie-value' } };
        err.response = { status: 500, data: { Detail: 'MaxUsersExceeded' } };
        throw err;
      });

      const res = await request(app)
        .post(route())
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          bookingId: 'BK-1',
          credentials: { cookies: [{ name: 'TPT', value: 'secret-cookie-value' }] },
        });

      expect(res.status).toBe(500);
      expect(res.body.code).toBe('nxMaxUsersExceeded');
      expect(res.body.requestId).toEqual(expect.any(String));
      expect(JSON.stringify(res.body)).not.toContain('secret-cookie-value');
    });
  });

  describe('bookingsProductSearch background session opt-in', () => {
    const route = () => `/products/${appName}/${userId}/${hint}/search`;

    it('strips allowCachedSession on single optionId lookups', async () => {
      plugin.searchProducts = jest.fn(async () => ({ products: [] }));

      const res = await request(app)
        .post(route())
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ optionId: 'OPT-1', allowCachedSession: true });

      expect(res.status).toBe(200);
      const [{ payload }] = plugin.searchProducts.mock.calls[0];
      expect(payload.allowCachedSession).toBeUndefined();
    });

    it('enables allowCachedSession on full catalog rebuilds', async () => {
      plugin.searchProducts = jest.fn(async () => ({
        products: [{ productId: 'P1', productName: 'Test', options: [{ optionId: 'O1', optionName: 'Opt' }] }],
      }));

      const res = await request(app)
        .post(route())
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ forceRefresh: true, fullSyncTrigger: 'organic' });

      expect(res.status).toBe(200);
      const [{ payload }] = plugin.searchProducts.mock.calls[0];
      expect(payload.allowCachedSession).toBe(true);
    });
  });

  describe('bookingTools safe error code and requestId', () => {
    it('returns safe code and requestId on upstream HTTP 500 without leaking cookies', async () => {
      plugin.listBookingReferenceData = jest.fn(async () => {
        const err = new Error('Request failed with status code 500');
        err.isAxiosError = true;
        err.config = { headers: { Cookie: 'TPT=private-cookie' } };
        err.response = { status: 500, data: { ErrorMessage: 'MaxUsersExceeded' } };
        throw err;
      });

      const res = await request(app)
        .post(`/booking-tools/${appName}/${userId}/${hint}/list_booking_reference_data`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          request: { categories: ['currencies'] },
          credentials: { cookies: [{ name: 'TPT', value: 'private-cookie' }] },
        });

      expect(res.status).toBe(500);
      expect(res.body.code).toBe('nxMaxUsersExceeded');
      expect(res.body.requestId).toEqual(expect.any(String));
      expect(JSON.stringify(res.body)).not.toContain('private-cookie');
    });

    it('strips allowCachedSession on availability, createBooking, cancel, confirm, allotment GET, validate, and affiliate agent routes', async () => {
      plugin.searchAvailability = jest.fn(async () => ({ availability: [] }));
      plugin.createBooking = jest.fn(async () => ({ bookingId: 'BK-99' }));
      plugin.cancelBooking = jest.fn(async () => ({ cancelled: true }));
      plugin.confirmBooking = jest.fn(async () => ({ confirmed: true }));
      plugin.queryAllotment = jest.fn(async () => ({ allotment: [] }));
      plugin.validateToken = jest.fn(async () => true);
      plugin.getAffiliateAgents = jest.fn(async () => ({ agents: [] }));

      await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/availability`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ optionId: 'OPT-1', allowCachedSession: true, sessionSource: 'background' })
        .expect(200);

      await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/booking`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ optionId: 'OPT-1', allowCachedSession: true, sessionSource: 'background' })
        .expect(200);

      await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/cancel`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ bookingId: 'BK-99', allowCachedSession: true, sessionSource: 'background' })
        .expect(200);

      await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/confirm`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ bookingId: 'BK-99', allowCachedSession: true, sessionSource: 'background' })
        .expect(200);

      await request(app)
        .get(`/allotment/${appName}/${hint}/${userId}`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .query({ optionId: 'OPT-1', allowCachedSession: 'true', sessionSource: 'background' })
        .expect(200);

      await request(app)
        .post(`/${appName}/${userId}/validate`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ sessionRequired: true, allowCachedSession: true, sessionSource: 'background' })
        .expect(200);

      await request(app)
        .post(`/affiliate/${appName}/${userId}/${hint}/agents`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ allowCachedSession: true, sessionSource: 'background' })
        .expect(200);

      expect(plugin.searchAvailability.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
      expect(plugin.createBooking.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
      expect(plugin.cancelBooking.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
      expect(plugin.confirmBooking.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
      expect(plugin.queryAllotment.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
      expect(plugin.validateToken.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
      expect(plugin.getAffiliateAgents.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
    });

    it('enables allowCachedSession on getAffiliateAgents only for admin + background header', async () => {
      plugin.getAffiliateAgents = jest.fn(async () => ({ agents: [] }));

      await request(app)
        .post(`/affiliate/${appName}/${userId}/${hint}/agents`)
        .set('Authorization', `Bearer ${process.env.adminKey}`)
        .set('X-TI2-Session-Source', 'background')
        .send({})
        .expect(200);

      expect(plugin.getAffiliateAgents.mock.calls[0][0].allowCachedSession).toBe(true);
      expect(plugin.getAffiliateAgents.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
    });

    it('omits inline credentials from request events and refuses backgroundJob queuing when credentials are sent', async () => {
      const seenEvents = [];
      const capture = payload => seenEvents.push(JSON.stringify(payload));
      plugin.events.on('request.start', capture);
      plugin.events.on('request.end', capture);
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));
      plugin.searchAvailability = jest.fn(async () => ({ availability: [] }));
      const secretCookie = 'secret-inline-cookie-marker';
      try {
        const searchRes = await request(app)
          .post(`/bookings/${appName}/${userId}/${hint}/search`)
          .set('Authorization', `Bearer ${createUserToken(userId)}`)
          .send({
            bookingId: 'BK-1',
            backgroundJob: true,
            credentials: { cookies: [{ name: 'TPT', value: secretCookie }] },
          })
          .expect(200);
        expect(searchRes.body.jobId).toBeUndefined();
        expect(searchRes.body.bookings).toEqual([]);

        const availRes = await request(app)
          .post(`/bookings/${appName}/${userId}/${hint}/availability`)
          .set('Authorization', `Bearer ${createUserToken(userId)}`)
          .send({
            optionId: 'OPT-1',
            backgroundJob: true,
            credentials: { cookies: [{ name: 'TPT', value: secretCookie }] },
          })
          .expect(200);
        expect(availRes.body.jobId).toBeUndefined();
        expect(seenEvents.join('\n')).not.toContain(secretCookie);
      } finally {
        plugin.events.off('request.start', capture);
        plugin.events.off('request.end', capture);
      }
    });

    it('preserves safe AgentCode rejection on availability without leaking cookies or raw provider text', async () => {
      plugin.searchAvailability = jest.fn(async () => {
        const err = new Error('Request failed with status code 500');
        err.isAxiosError = true;
        err.config = { headers: { Cookie: 'TPT=secret-avail-cookie' } };
        err.response = {
          status: 500,
          data: { Detail: 'Field AgentCode: AgentCode (AGT001) is not a value found raw-secret-marker' },
        };
        throw err;
      });

      const res = await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/availability`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          supplierOptionSearch: { supplierCode: 'SUP1' },
          credentials: { cookies: [{ name: 'TPT', value: 'secret-avail-cookie' }] },
        });

      expect(res.status).toBe(500);
      expect(res.body.code).toBe('nxAgentRejected');
      expect(res.body.message).toBe('AgentCode (AGT001) is not a value found in the FullAgent code table');
      expect(JSON.stringify(res.body)).not.toContain('secret-avail-cookie');
      expect(JSON.stringify(res.body)).not.toContain('raw-secret-marker');
    });

    it('redacts non-Axios plugin errors that carry safeMessage without leaking raw provider text', async () => {
      plugin.listBookingReferenceData = jest.fn(async () => {
        const err = new Error('raw provider detail secret-leak-marker');
        err.status = 502;
        err.code = 'nxUpstreamError';
        err.safeMessage = 'TourPlan NX could not read currencies';
        throw err;
      });

      const res = await request(app)
        .post(`/booking-tools/${appName}/${userId}/${hint}/list_booking_reference_data`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          request: { categories: ['currencies'] },
          credentials: { cookies: [{ name: 'TPT', value: 'private-cookie' }] },
        });

      expect(res.status).toBe(502);
      expect(res.body.code).toBe('nxUpstreamError');
      expect(res.body.message).toBe('TourPlan NX could not read currencies');
      expect(JSON.stringify(res.body)).not.toContain('secret-leak-marker');
    });

    it('rejects undeclared, internal, unknown-plugin, or type-override jobRun calls', async () => {
      const searchRes = await request(app)
        .post(`/${appName}/${userId}/${hint}/jobRun`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          payload: {
            method: 'searchItineraries',
            payload: { bookingId: 'BK-1', allowCachedSession: true },
          },
        });
      expect(searchRes.status).toBe(403);

      const internalRes = await request(app)
        .post(`/${appName}/${userId}/${hint}/jobRun`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          payload: {
            method: '_makeRequest',
            payload: { allowCachedSession: true },
          },
        });
      expect(internalRes.status).toBe(403);

      const unknownPluginRes = await request(app)
        .post(`/unknown-app/${userId}/${hint}/jobRun`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          payload: {
            method: 'dailyReport',
          },
        });
      expect(unknownPluginRes.status).toBe(404);

      const overrideMethodNameRes = await request(app)
        .post(`/${appName}/${userId}/${hint}/jobRun`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          payload: {
            method: 'dailyReport',
            payload: {
              methodName: '$bookingsProductSearchInternal',
              args: { appKey: appName, userId, hint, payload: { forceRefresh: true } },
            },
          },
        });
      expect(overrideMethodNameRes.status).toBe(403);

      const overrideTypeRes = await request(app)
        .post(`/${appName}/${userId}/${hint}/jobRun`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          payload: {
            type: 'api',
            method: 'dailyReport',
          },
        });
      expect(overrideTypeRes.status).toBe(403);

      const credJobRes = await request(app)
        .post(`/${appName}/${userId}/${hint}/jobRun`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          payload: {
            method: 'dailyReport',
            payload: { credentials: { cookies: [{ name: 'TPT', value: 'secret' }] } },
          },
        });
      expect(credJobRes.status).toBe(400);
    });
  });
});
