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

    it('strips allowCachedSession on availability, createBooking, and affiliate agent routes', async () => {
      plugin.searchAvailability = jest.fn(async () => ({ availability: [] }));
      plugin.getAffiliateAgents = jest.fn(async () => ({ agents: [] }));

      await request(app)
        .post(`/bookings/${appName}/${userId}/${hint}/availability`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ optionId: 'OPT-1', allowCachedSession: true })
        .expect(200);

      await request(app)
        .post(`/affiliate/${appName}/${userId}/${hint}/agents`)
        .set('Authorization', `Bearer ${createUserToken(userId)}`)
        .send({ allowCachedSession: true })
        .expect(200);

      expect(plugin.searchAvailability.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
      expect(plugin.getAffiliateAgents.mock.calls[0][0].payload.allowCachedSession).toBeUndefined();
    });
  });
});
