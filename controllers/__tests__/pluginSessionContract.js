/* globals beforeAll beforeEach describe expect it jest */
const request = require('supertest');
const testUtils = require('../../test/utils');

// Generic contract between Ti2 and plugins whose requests carry user session credentials:
// caller context, full catalog refresh flag, credential client opt-in, safe plugin errors,
// middleware cache opt-out, and jobRun limits.
describe('plugin session contract', () => {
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
    plugin.capabilities = { weeklyProductCatalogSync: true };
    ({ userId } = await utils.appSetup({ appName, tokenHint: hint }));
  });

  beforeEach(() => {
    plugin.requiresCredentialClient = false;
  });

  describe('caller context', () => {
    const route = () => `/bookings/${appName}/${userId}/${hint}/search`;

    it('reports an interactive source for user tokens even with the background header', async () => {
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));

      await request(app)
        .post(route())
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .set('X-TI2-Session-Source', 'background')
        .send({ bookingId: 'BK-1' })
        .expect(200);

      const [{ caller }] = plugin.searchItineraries.mock.calls[0];
      expect(caller).toEqual({ subject: `user:${userId}`, source: 'interactive' });
    });

    it('reports an interactive source for admin tokens without the background header', async () => {
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));

      await request(app)
        .post(route())
        .set('Authorization', `Bearer ${process.env.adminKey}`)
        .send({ bookingId: 'BK-1' })
        .expect(200);

      const [{ caller }] = plugin.searchItineraries.mock.calls[0];
      expect(caller).toEqual({ subject: 'admin', source: 'interactive' });
    });

    it('reports a background source only for admin tokens with X-TI2-Session-Source: background', async () => {
      plugin.searchItineraries = jest.fn(async () => ({ bookings: [] }));

      await request(app)
        .post(route())
        .set('Authorization', `Bearer ${process.env.adminKey}`)
        .set('X-TI2-Session-Source', 'background')
        .send({ bookingId: 'BK-1' })
        .expect(200);

      const [{ caller }] = plugin.searchItineraries.mock.calls[0];
      expect(caller).toEqual({ subject: 'admin', source: 'background' });
    });

    it('passes caller context to agent, availability, booking, booking field and allotment calls', async () => {
      plugin.getAffiliateAgents = jest.fn(async () => ({ agents: [] }));
      plugin.searchAvailability = jest.fn(async () => ({ availability: [] }));
      plugin.createBooking = jest.fn(async () => ({ bookingId: 'BK-99' }));
      plugin.getCreateItineraryFields = jest.fn(async () => ({ fields: [] }));
      plugin.queryAllotment = jest.fn(async () => ({ allotment: [] }));
      const admin = req => req
        .set('Authorization', `Bearer ${process.env.adminKey}`)
        .set('X-TI2-Session-Source', 'background');

      await admin(request(app).post(`/affiliate/${appName}/${userId}/${hint}/agents`)).send({}).expect(200);
      await admin(request(app).post(`/bookings/${appName}/${userId}/${hint}/availability`))
        .send({ optionId: 'OPT-1' }).expect(200);
      await admin(request(app).post(`/bookings/${appName}/${userId}/${hint}/booking`))
        .send({ optionId: 'OPT-1' }).expect(200);
      await admin(request(app).get(`/bookings/${appName}/${userId}/${hint}/custom-fields`))
        .expect(200);
      await admin(request(app).get(`/allotment/${appName}/${hint}/${userId}`))
        .query({ optionId: 'OPT-1' }).expect(200);

      const background = { subject: 'admin', source: 'background' };
      expect(plugin.getAffiliateAgents.mock.calls[0][0].caller).toEqual(background);
      expect(plugin.searchAvailability.mock.calls[0][0].caller).toEqual(background);
      expect(plugin.createBooking.mock.calls[0][0].caller).toEqual(background);
      expect(plugin.getCreateItineraryFields.mock.calls[0][0].caller).toEqual(background);
      expect(plugin.queryAllotment.mock.calls[0][0].caller).toEqual(background);
    });
  });

  describe('full catalog refresh flag', () => {
    const route = () => `/products/${appName}/${userId}/${hint}/search`;

    it('does not mark scoped optionId lookups as a full catalog refresh', async () => {
      plugin.searchProducts = jest.fn(async () => ({ products: [] }));

      await request(app)
        .post(route())
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ optionId: 'OPT-1' })
        .expect(200);

      const [args] = plugin.searchProducts.mock.calls[0];
      expect(args.fullCatalogRefresh).toBeUndefined();
    });

    it('marks the locked full catalog rebuild', async () => {
      plugin.searchProducts = jest.fn(async () => ({
        products: [{ productId: 'P1', productName: 'Test', options: [{ optionId: 'O1', optionName: 'Opt' }] }],
      }));

      await request(app)
        .post(route())
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ forceRefresh: true, fullSyncTrigger: 'organic' })
        .expect(200);

      const [args] = plugin.searchProducts.mock.calls[0];
      expect(args.fullCatalogRefresh).toBe(true);
    });
  });

  describe('credential client and error redaction', () => {
    const axiosFailure = (cookie, data) => {
      const err = new Error('Request failed with status code 500');
      err.isAxiosError = true;
      err.config = { headers: { Cookie: cookie } };
      err.response = { status: 500, data };
      return err;
    };

    it('redacts Axios errors for plugins that set requiresCredentialClient, without inline credentials', async () => {
      plugin.requiresCredentialClient = true;
      plugin.searchItineraries = jest.fn(async ({ axios }) => {
        expect(typeof axios.create).toBe('function');
        throw axiosFailure('session=stored-cookie', { errorMessage: 'raw-provider-marker' });
      });

      const res = await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/search`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ bookingId: 'BK-1' });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ message: 'Booking search request failed' });
      expect(JSON.stringify(res.body)).not.toContain('stored-cookie');
      expect(JSON.stringify(res.body)).not.toContain('raw-provider-marker');
    });

    it('returns only safeMessage, code and requestId for a safe plugin Axios error', async () => {
      plugin.searchItineraries = jest.fn(async () => {
        const err = axiosFailure('session=secret-cookie-value', { Detail: 'raw-provider-marker' });
        err.code = 'providerBusy';
        err.safeMessage = 'The booking system is busy.';
        throw err;
      });

      const res = await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/search`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          bookingId: 'BK-1',
          credentials: { cookies: [{ name: 'session', value: 'secret-cookie-value' }] },
        });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        message: 'The booking system is busy.',
        code: 'providerBusy',
        requestId: expect.any(String),
      });
    });

    it('returns safe plugin errors on routes without a credential client', async () => {
      plugin.requiresCredentialClient = false;
      plugin.searchAvailability = jest.fn(async () => {
        const err = new Error('raw provider detail secret-leak-marker');
        err.status = 428;
        err.code = 'sessionRequired';
        err.safeMessage = 'Sign in to the booking system first.';
        throw err;
      });

      const res = await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/availability`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ optionId: 'OPT-1' });

      expect(res.status).toBe(428);
      expect(res.body).toEqual({
        message: 'Sign in to the booking system first.',
        code: 'sessionRequired',
        requestId: expect.any(String),
      });
    });

    it('returns safe plugin errors from booking tools without leaking raw provider text', async () => {
      plugin.listBookingReferenceData = jest.fn(async () => {
        const err = new Error('raw provider detail secret-leak-marker');
        err.status = 502;
        err.code = 'providerUnavailable';
        err.safeMessage = 'The booking system could not read currencies.';
        throw err;
      });

      const res = await request(app)
        .post(`/booking-tools/${appName}/${userId}/${hint}/list_booking_reference_data`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({
          request: { categories: ['currencies'] },
          credentials: { cookies: [{ name: 'session', value: 'private-cookie' }] },
        });

      expect(res.status).toBe(502);
      expect(res.body.code).toBe('providerUnavailable');
      expect(res.body.message).toBe('The booking system could not read currencies.');
      expect(JSON.stringify(res.body)).not.toContain('secret-leak-marker');
      expect(JSON.stringify(res.body)).not.toContain('private-cookie');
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
            credentials: { cookies: [{ name: 'session', value: secretCookie }] },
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
            credentials: { cookies: [{ name: 'session', value: secretCookie }] },
          })
          .expect(200);
        expect(availRes.body.jobId).toBeUndefined();
        expect(seenEvents.join('\n')).not.toContain(secretCookie);
      } finally {
        plugin.events.off('request.start', capture);
        plugin.events.off('request.end', capture);
      }
    });
  });

  describe('middleware cache opt-out', () => {
    it('does not cache a default cached operation that the plugin sets to cacheInMiddleware: false', async () => {
      const previousCacheSettings = plugin.cacheSettings;
      plugin.cacheSettings = { getAffiliateAgents: { cacheInMiddleware: false } };
      plugin.getAffiliateAgents = jest.fn(async () => ({ agents: [] }));
      try {
        const route = `/affiliate/${appName}/${userId}/${hint}/agents`;
        await request(app).get(route).set('Authorization', `Bearer ${createUserToken(userId)}`).expect(200);
        await request(app).get(route).set('Authorization', `Bearer ${createUserToken(userId)}`).expect(200);
        expect(plugin.getAffiliateAgents).toHaveBeenCalledTimes(2);
      } finally {
        plugin.cacheSettings = previousCacheSettings;
      }
    });
  });

  describe('jobRun limits', () => {
    it('rejects undeclared, internal, unknown-plugin, type-override and credentialed jobRun calls', async () => {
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
      expect((await jobRun(appName, {
        method: 'dailyReport',
        payload: { credentials: { cookies: [{ name: 'session', value: 'secret' }] } },
      })).status).toBe(400);
    });
  });
});
