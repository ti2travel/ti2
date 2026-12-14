/* globals beforeAll describe it expect jest beforeEach */

const chance = require('chance').Chance();
const hash = require('object-hash');
const cache = require('../../cache');
const productSearchCacheKey = require('../../lib/productSearchCacheKey');
const { UserAppKey } = require('../../models');

const { env: { adminKey } } = process;

describe('user: bookings controller', () => {
  const testUtils = require('../../test/utils');
  const newApp = {
    name: 'travelgate',
    packageName: 'ti2-travelgate',
    adminEmail: 'engineering+travelgate@tourconnect.com',
  };
  const appKey = newApp.name;
  // Generate a random userId for better test isolation
  const userId = `test-user-${chance.guid()}`;
  const token = {
    endpoint: 'https://api.travelgatex.com',
    apiKey: chance.guid(),
    client: 'tourconnect',
  };
  const newIntegration = {
    tokenHint: 'testingToken',
    token,
  };
  let doApiDelete;
  let doApiGet;
  let doApiPost;
  let plugins;
  let userToken;
  let appSetup;
  let createUserToken;
  let sqldb;
  
  beforeAll(async () => {
    ({
      doApiDelete,
      doApiGet,
      doApiPost,
      plugins,
      appSetup,
      createUserToken,
      sqldb,
    } = await testUtils({
      plugins: [newApp.name],
    }));

    // drop all related cache keys, clean slate for this user
    const cacheKey = hash({
      appKey,
      userId,
      hint: 'testingToken',
      operationId: 'bookingsProductSearch',
    });
    await cache.drop({
      pluginName: appKey,
      key: cacheKey,
    });
    await cache.drop({
      pluginName: appKey,
      key: `${cacheKey}:lock`,
    });
    
    // Create user token
    userToken = createUserToken(userId);
    expect(userToken).toBeTruthy();
    
    // Create the user
    await doApiPost({
      url: '/user',
      token: adminKey,
      payload: { userId, email: `${userId}@example.com` },
    });
    
    // create the travelGage+User setup
    let userAppKeys = [];
    ({ userAppKeys } = await doApiGet({
      url: `/user/${userId}/apps`,
      token: userToken,
    }));
    
    // Check if we need to create the integration
    if (!userAppKeys.find(e => e.hint === newIntegration.tokenHint
      && e.integrationId === newApp.name)) {
      // relation does not exist
      const { value } = await doApiPost({
        url: `/${appKey}/${userId}`,
        token: userToken,
        payload: newIntegration,
      });
      expect(value).toBeTruthy();
    }
  });
  beforeEach(async () => {
    jest.clearAllMocks();
  });
  describe('bookings', ()=> {
    it('should be able to search a for a booking', async () => {
      const payload = {
        bookingId: '', supplierBookingId: '', name: '',
      };
      const { bookings } = await doApiPost({
        url: `/bookings/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload,
      });
      expect(plugins[0].searchItineraries).toHaveBeenCalled();
      expect(Array.isArray(bookings)).toBeTruthy();
      expect(plugins[0].searchItineraries.mock.calls[0][0].payload).toEqual(payload);
      expect(plugins[0].searchItineraries.mock.calls[0][0].token).toEqual(token);
    });

    it('uses the saved company map when searching any connection for the app', async () => {
      const companyId = chance.guid();
      const url = `/settings/${appKey}/${companyId}`;
      const bookingStatusMap = { X1: 'CANCELLED' };
      await doApiPost({ url, token: adminKey, payload: { settings: { bookingStatusMap } } });
      for (const hint of ['one', 'two']) {
        await doApiPost({
          url: `/${appKey}/${companyId}`, token: adminKey,
          payload: { tokenHint: hint, token },
        });
        plugins[0].searchItineraries.mockImplementationOnce(async ({ token: saved }) => ({
          bookings: [{ bookingId: 'sample', normalizedStatus: saved.bookingStatusMap.X1 }],
        }));
        const result = await doApiPost({
          url: `/bookings/${appKey}/${companyId}/${hint}/search`, token: adminKey,
          payload: { bookingId: 'sample', bookingStatusMap: { X1: 'QUOTE' } },
        });
        expect(result.bookings).toEqual([{ bookingId: 'sample', normalizedStatus: 'CANCELLED' }]);
      }
    });

    it('holds a supplier-cache writer while an itinerary search can save booking statuses', async () => {
      const hint = 'testingToken';
      let writerActiveDuringSearch = false;
      let releaseSearch;
      const searchStarted = new Promise(resolve => {
        plugins[0].searchItineraries.mockImplementationOnce(() => (
          cache.supplierCacheWritesActive({ pluginName: appKey, userId, hint })
            .then(active => {
              writerActiveDuringSearch = active;
              resolve();
              return new Promise(done => {
                releaseSearch = () => done({ bookings: [{ bookingId: 'booking-1' }] });
              });
            })
        ));
      });
      const request = doApiPost({
        url: `/bookings/${appKey}/${userId}/${hint}/search`,
        token: userToken,
        payload: { bookingId: 'booking-1' },
      });
      try {
        await searchStarted;
        expect(writerActiveDuringSearch).toBe(true);
        releaseSearch();
        await expect(request).resolves.toMatchObject({
          bookings: [{ bookingId: 'booking-1' }],
        });
        expect(await cache.supplierCacheWritesActive({
          pluginName: appKey, userId, hint,
        })).toBe(false);
      } finally {
        if (releaseSearch) releaseSearch();
        await request.catch(() => {});
      }
    });

    it('does not search itineraries while deletion is clearing booking-status caches', async () => {
      const hint = 'testingToken';
      const fenceKey = `${productSearchCacheKey({ userId, hint })}:deletion`;
      await cache.save({
        pluginName: appKey,
        key: fenceKey,
        value: 'deletion-owner',
        ttl: 60,
      });
      const originalLockWaitMs = process.env.PRODUCT_SEARCH_LOCK_WAIT_MS;
      process.env.PRODUCT_SEARCH_LOCK_WAIT_MS = '10';
      try {
        await expect(doApiPost({
          url: `/bookings/${appKey}/${userId}/${hint}/search`,
          token: userToken,
          payload: { bookingId: 'booking-1' },
        })).rejects.toMatchObject({ response: { status: 503 } });
        expect(plugins[0].searchItineraries).not.toHaveBeenCalled();
      } finally {
        await cache.drop({ pluginName: appKey, key: fenceKey });
        if (originalLockWaitMs === undefined) delete process.env.PRODUCT_SEARCH_LOCK_WAIT_MS;
        else process.env.PRODUCT_SEARCH_LOCK_WAIT_MS = originalLockWaitMs;
      }
    });

    it('does not search itineraries when the credential disappears before the plugin call', async () => {
      const hint = 'testingToken';
      const findOne = UserAppKey.findOne.bind(UserAppKey);
      let lookups = 0;
      const spy = jest.spyOn(UserAppKey, 'findOne').mockImplementation(async (...args) => {
        lookups += 1;
        if (lookups > 1) return null;
        return findOne(...args);
      });
      try {
        await expect(doApiPost({
          url: `/bookings/${appKey}/${userId}/${hint}/search`,
          token: userToken,
          payload: { bookingId: 'booking-1' },
        })).rejects.toMatchObject({ response: { status: 410 } });
        expect(plugins[0].searchItineraries).not.toHaveBeenCalled();
        expect(await cache.supplierCacheWritesActive({
          pluginName: appKey, userId, hint,
        })).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it('registers a hintless itinerary search on the selected credential hint', async () => {
      const hint = 'testingToken';
      let releaseSearch;
      let pluginHint;
      const searchStarted = new Promise(resolve => {
        plugins[0].searchItineraries.mockImplementationOnce(args => {
          pluginHint = args.hint;
          resolve();
          return new Promise(done => {
            releaseSearch = () => done({ bookings: [{ bookingId: 'booking-1' }] });
          });
        });
      });
      const request = doApiPost({
        url: `/bookings/${appKey}/${userId}/search`,
        token: userToken,
        payload: { bookingId: 'booking-1' },
      });
      try {
        await searchStarted;
        expect(pluginHint).toBe(hint);
        expect(await cache.supplierCacheWritesActive({
          pluginName: appKey, userId, hint,
        })).toBe(true);
        expect(await cache.supplierCacheWritesActive({
          pluginName: appKey, userId, hint: undefined,
        })).toBe(false);
        releaseSearch();
        await request;
      } finally {
        if (releaseSearch) releaseSearch();
        await request.catch(() => {});
      }
    });

    it('blocks a hintless itinerary search with the selected credential deletion fence', async () => {
      const hint = 'testingToken';
      const fenceKey = `${productSearchCacheKey({ userId, hint })}:deletion`;
      await cache.save({
        pluginName: appKey,
        key: fenceKey,
        value: 'deletion-owner',
        ttl: 60,
      });
      const originalLockWaitMs = process.env.PRODUCT_SEARCH_LOCK_WAIT_MS;
      process.env.PRODUCT_SEARCH_LOCK_WAIT_MS = '10';
      try {
        await expect(doApiPost({
          url: `/bookings/${appKey}/${userId}/search`,
          token: userToken,
          payload: { bookingId: 'booking-1' },
        })).rejects.toMatchObject({ response: { status: 503 } });
        expect(plugins[0].searchItineraries).not.toHaveBeenCalled();
      } finally {
        await cache.drop({ pluginName: appKey, key: fenceKey });
        if (originalLockWaitMs === undefined) delete process.env.PRODUCT_SEARCH_LOCK_WAIT_MS;
        else process.env.PRODUCT_SEARCH_LOCK_WAIT_MS = originalLockWaitMs;
      }
    });

    it('holds the selected credential product-search lock for a hintless catalog search', async () => {
      const hint = 'testingToken';
      const cacheKey = productSearchCacheKey({ userId, hint });
      const missingHintKey = productSearchCacheKey({ userId, hint: undefined });
      await cache.drop({ pluginName: appKey, key: cacheKey });
      await cache.drop({ pluginName: appKey, key: `${cacheKey}:lock` });
      await cache.drop({ pluginName: appKey, key: `${missingHintKey}:lock` });
      let releaseSearch;
      let pluginHint;
      const searchStarted = new Promise(resolve => {
        plugins[0].searchProducts.mockImplementationOnce(args => {
          pluginHint = args.hint;
          resolve();
          return new Promise(done => {
            releaseSearch = () => done({
              products: [{ productId: 'hintless-product', productName: 'Hintless', options: [] }],
            });
          });
        });
      });
      const request = doApiPost({
        url: `/products/${appKey}/${userId}/search`,
        token: userToken,
        payload: {},
      });
      try {
        await searchStarted;
        expect(pluginHint).toBe(hint);
        expect(await cache.get({ pluginName: appKey, key: `${cacheKey}:lock` })).toEqual(expect.any(String));
        expect(await cache.get({
          pluginName: appKey, key: `${missingHintKey}:lock`,
        })).toBeNull();
        releaseSearch();
        await request;
      } finally {
        if (releaseSearch) releaseSearch();
        await request.catch(() => {});
        await cache.drop({ pluginName: appKey, key: cacheKey });
        await cache.drop({ pluginName: appKey, key: `${cacheKey}:lock` });
        await cache.drop({ pluginName: appKey, key: `${cacheKey}:lastUpdated` });
      }
    });

  });

  it('should be able to search for availabiility', async () => {
    const payload = {
      travelDateStart: '12/30/2025',
      travelDateEnd: '01/15/2026',
      dateFormat: 'MM/DD/YYYY',
      occupancies: [{ paxes: [{ age: 30 }, { age: 40 }] }],
      currency: 'EUR',
      market: 'ES',
      language: 'es',
      nationality: 'ES',
    };
    const { availability } = await doApiPost({
      url: `/bookings/${appKey}/${userId}/testingToken/availability`,
      token: userToken,
      payload,
    });
    expect(plugins[0].searchAvailability).toHaveBeenCalled();
    expect(Array.isArray(availability)).toBeTruthy();
    expect(plugins[0].searchAvailability.mock.calls[0][0].payload).toEqual(payload);
    expect(plugins[0].searchAvailability.mock.calls[0][0].token).toEqual(token);
  });
  it('should be able to obtain a quote', async () => {
    const payload = {
      id: chance.guid(), // availability result id
      travelDateStart: '12/30/2025',
      travelDateEnd: '01/15/2026',
      dateFormat: 'MM/DD/YYYY',
      occupancies: [{ paxes: [{ age: 30 }, { age: 40 }] }],
      currency: 'EUR',
      market: 'ES',
      language: 'es',
      nationality: 'ES',
    };
    const { quote } = await doApiPost({
      url: `/bookings/${appKey}/${userId}/testingToken/quote`,
      token: userToken,
      payload,
    });
    expect(plugins[0].searchQuote).toHaveBeenCalled();
    expect(Array.isArray(quote)).toBeTruthy();
    expect(plugins[0].searchQuote.mock.calls[0][0].payload).toEqual(payload);
    expect(plugins[0].searchQuote.mock.calls[0][0].token).toEqual(token);
  });
  it('should be able create a booking', async () => {
    const payload = {
      id: chance.guid(),
    };
    await doApiPost({
      url: `/bookings/${appKey}/${userId}/testingToken/booking`,
      token: userToken,
      payload,
    });
    expect(plugins[0].createBooking).toHaveBeenCalled();
    expect(plugins[0].createBooking.mock.calls[0][0].payload).toEqual(payload);
    expect(plugins[0].createBooking.mock.calls[0][0].token).toEqual(token);
  });
  it('should be able to confirm a booking (with hint)', async () => {
    const payload = {
      bookingId: '14226',
    };
    await doApiPost({
      url: `/bookings/${appKey}/${userId}/testingToken/confirm`,
      token: userToken,
      payload,
    });
    expect(plugins[0].confirmBooking).toHaveBeenCalled();
    expect(plugins[0].confirmBooking.mock.calls[0][0].payload).toEqual(payload);
    expect(plugins[0].confirmBooking.mock.calls[0][0].token).toEqual(token);
  });
  it('should be able to confirm a booking (no hint)', async () => {
    const payload = {
      bookingId: '14226',
    };
    await doApiPost({
      url: `/bookings/${appKey}/${userId}/confirm`,
      token: userToken,
      payload,
    });
    expect(plugins[0].confirmBooking).toHaveBeenCalled();
    expect(plugins[0].confirmBooking.mock.calls[0][0].payload).toEqual(payload);
    expect(plugins[0].confirmBooking.mock.calls[0][0].token).toEqual(token);
  });
  it('should emit cancelBooking operation metadata when cancelling', async () => {
    const payload = {
      bookingId: chance.guid(),
    };
    const emitSpy = jest.spyOn(plugins[0].events, 'emit');
    try {
      await doApiPost({
        url: `/bookings/${appKey}/${userId}/testingToken/cancel`,
        token: userToken,
        payload,
      });
      expect(plugins[0].cancelBooking).toHaveBeenCalled();
      expect(plugins[0].cancelBooking.mock.calls[0][0].payload).toEqual(payload);
      expect(plugins[0].cancelBooking.mock.calls[0][0].token).toEqual(token);
      expect(emitSpy).toHaveBeenCalledWith(
        'bookingsCancelBooking',
        expect.objectContaining({
          userId,
          hint: 'testingToken',
          operationId: 'cancelBooking',
          pluginName: appKey,
        }),
      );
    } finally {
      emitSpy.mockRestore();
    }
  });
  it('should forward inline credentials directly to create booking', async () => {
    const payload = {
      id: chance.guid(),
      credentials: {
        sessionValue: 'abc123',
      },
    };
    await doApiPost({
      url: `/bookings/${appKey}/${userId}/testingToken/booking`,
      token: userToken,
      payload,
    });
    expect(plugins[0].createBooking).toHaveBeenCalled();
    expect(plugins[0].createBooking.mock.calls[0][0].payload).toEqual(payload);
  });
  it('should support POST affiliate agents with inline credentials', async () => {
    const payload = {
      credentials: {
        sessionValue: 'agent-credential',
      },
    };
    const { agents } = await doApiPost({
      url: `/affiliate/${appKey}/${userId}/testingToken/agents`,
      token: userToken,
      payload,
    });
    expect(Array.isArray(agents)).toBeTruthy();
    expect(plugins[0].getAffiliateAgents).toHaveBeenCalledTimes(1);
    expect(plugins[0].getAffiliateAgents.mock.calls[0][0].payload).toEqual(payload);
  });
  it('should support POST custom-fields with inline credentials', async () => {
    const payload = {
      productId: 'prod-1',
      credentials: {
        sessionValue: 'fields-credential',
      },
    };
    const response = await doApiPost({
      url: `/bookings/${appKey}/${userId}/testingToken/custom-fields`,
      token: userToken,
      payload,
    });
    expect(response.customFields).toEqual([]);
    expect(plugins[0].getCreateItineraryFields).toHaveBeenCalledTimes(1);
    expect(plugins[0].getCreateItineraryFields.mock.calls[0][0].payload).toEqual(payload);
  });
  it('should return 422 when stored app token is corrupted on bookings endpoint', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const [originalRows] = await sqldb.query(
      'SELECT id, appKey FROM UserAppKeys WHERE integrationId = :integrationId AND userId = :userId AND hint = :hint',
      {
        replacements: {
          integrationId: appKey,
          userId,
          hint: 'testingToken',
        },
      },
    );
    await sqldb.query(
      'UPDATE UserAppKeys SET appKey = :appKey WHERE integrationId = :integrationId AND userId = :userId AND hint = :hint',
      {
        replacements: {
          appKey: 'corrupted-token-without-delimiter',
          integrationId: appKey,
          userId,
          hint: 'testingToken',
        },
      },
    );
    try {
      const returnValue = await doApiPost({
        url: `/bookings/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload: {
          bookingId: '',
          supplierBookingId: '',
          name: '',
        },
        expectStatusCode: 422,
      });
      expect(returnValue.message).toBe(
        'Stored integration token is invalid. Please re-save credentials.',
      );
    } finally {
      await Promise.all(originalRows.map(currentRow => sqldb.query(
        'UPDATE UserAppKeys SET appKey = :appKey WHERE id = :id',
        {
          replacements: {
            id: currentRow.id,
            appKey: currentRow.appKey,
          },
        },
      )));
      consoleErrorSpy.mockRestore();
    }
  });

  describe('product search with empty cache', () => {
    const productSearchCacheKey = hash({
      userId,
      hint: 'testingToken',
      operationId: 'bookingsProductSearch',
    });

    beforeEach(async () => {
      // Clear cache before each test
      await cache.drop({ pluginName: appKey, key: productSearchCacheKey });
      await cache.drop({ pluginName: appKey, key: `${productSearchCacheKey}:lock` });
      await cache.drop({ pluginName: appKey, key: `${productSearchCacheKey}:lastUpdated` });
      await cache.drop({ pluginName: appKey, key: `${productSearchCacheKey}:jobLock` });
      jest.clearAllMocks();
    });

    it('should fetch from plugin when cache is empty and no search filter', async () => {
      // First call: set up empty cache
      plugins[0].searchProducts.mockImplementationOnce(() => ({ products: [] }));
      await doApiPost({
        url: `/products/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload: {},
      });

      // Second call: cache is empty, no filter - should call plugin again
      plugins[0].searchProducts.mockImplementationOnce(() => ({
        products: [{ productId: '999', productName: 'Fresh Product', options: [] }],
      }));
      const { products } = await doApiPost({
        url: `/products/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload: {},
      });

      expect(plugins[0].searchProducts).toHaveBeenCalledTimes(2);
      expect(products).toHaveLength(1);
      expect(products[0].productName).toBe('Fresh Product');
    });

    it('should return empty when searching with filter on empty cache', async () => {
      // Set up empty cache first
      plugins[0].searchProducts.mockImplementationOnce(() => ({ products: [] }));
      await doApiPost({
        url: `/products/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload: {},
      });

      // Search with filter on empty cache - should return empty (filter finds nothing)
      const { products } = await doApiPost({
        url: `/products/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload: { searchInput: 'nonexistent' },
      });

      expect(products).toHaveLength(0);
    });

    it('should return cached products when cache has data', async () => {
      // Set up cache with products
      plugins[0].searchProducts.mockImplementationOnce(() => ({
        products: [{ productId: '123', productName: 'Cached Product', options: [] }],
      }));
      await doApiPost({
        url: `/products/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload: {},
      });

      // Second call - should return cached data
      const { products } = await doApiPost({
        url: `/products/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload: {},
      });

      expect(products).toHaveLength(1);
      expect(products[0].productName).toBe('Cached Product');
    });

    it('should forward inline credentials directly to product search', async () => {
      const payload = {
        credentials: {
          sessionValue: 'product-credential',
        },
      };

      await doApiPost({
        url: `/products/${appKey}/${userId}/testingToken/search`,
        token: userToken,
        payload,
      });

      expect(plugins[0].searchProducts).toHaveBeenCalledTimes(1);
      expect(plugins[0].searchProducts.mock.calls[0][0].payload).toEqual({
        ...payload,
        forceRefresh: false,
      });
    });
  });
});
