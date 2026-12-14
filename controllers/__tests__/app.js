/* globals beforeAll describe it expect */
const chance = require('chance').Chance();
const crypto = require('crypto');
const jwt = require('jwt-promise');
const R = require('ramda');

const slugify = require('../../test/slugify');
const { queue } = require('../../worker/queue');
let appController = require('../app');

const { env: { adminKey, jwtSecret } } = process;

describe('app', () => {
  const testUtils = require('../../test/utils');
  const appName = slugify(
    chance.company(),
  );
  const otherAppName = slugify(chance.company());
  const newApp = {
    name: appName,
    packageName: `ti2-${appName}`,
    adminEmail: chance.email(),
  };
  let doApiPost;
  let doApiGet;
  let doApiPut;
  let doApiDelete;
  let db;
  let plugins;
  let appKey;
  const userId = chance.guid();
  const apiKey = chance.guid();
  // this token can be as long needed
  const token = {
    endpoint: chance.url(),
    apiKey,
  };
  const encodePayload = {
    payload: { lorem: chance.paragraph() },
  };
  let encodedKey;
  beforeAll(async () => {
    ({
      doApiPost, doApiGet, doApiPut, doApiDelete, plugins, sqldb: db,
    } = await testUtils({
      plugins: [appName, otherAppName],
    }));
    appController = appController([appName]);
  });
  it('should create a new app', async () => {
    ({ value: appKey } = await doApiPost({
      url: '/app',
      token: adminKey,
      payload: newApp,
    }));
    expect(appKey).toBeTruthy();
  });
  it('should encode an arbitrary object', async () => {
    ({ value: encodedKey } = await doApiPut({
      url: `/app/encode/${appName}`,
      token: appKey,
      payload: encodePayload,
    }));
    expect(encodedKey).toBeTruthy();
  });
  it('the encoded key should be decodable', async () => {
    const decoded = await jwt.verify(encodedKey, `${appName}.${jwtSecret}`);
    expect(decoded).toEqual(expect.objectContaining(encodePayload));
  });
  it('should be able to create a user token for the app', async () => {
    const { value } = await doApiPost({
      url: `/${appName}/${userId}`,
      token: appKey,
      payload: {
        tokenHint: apiKey.split('-')[0],
        token,
      },
    });
    expect(parseInt(value, 10)).toBeGreaterThan(0);
    expect(await db.models.CronJobs.count({
      where: { userId, hint: apiKey.split('-')[0], pluginName: appName },
    })).toBeGreaterThan(0);
    expect(await db.models.CronJobs.count({
      where: { userId, hint: apiKey.split('-')[0], pluginName: otherAppName },
    })).toBe(0);
  });
  it('should be able to test a user token for the app', async () => {
    const { valid } = await doApiPost({
      url: `/${appName}/${userId}/validate`,
      token: appKey,
      payload: {
        tokenHint: apiKey.split('-')[0],
      },
    });
    expect(valid).toBe(true);
  });
  describe('jobs', () => {
    it('the scheduled job should have been created for the user', async () => {
      const jobs = R.path(
        ['jobs'],
        await appController.getAppScheduledJobs({
          integrationId: appName,
          userId,
        }),
      );
      expect(Array.isArray(jobs)).toBeTruthy();
      expect(R.head(R.project(['pluginJobId', 'cron'], jobs)))
        .toEqual({
          pluginJobId: 'dailyReport',
          cron: '0 9 * * *',
        });
    });
    it('replaces the repeatable definition when a cron pattern changes', async () => {
      const plugin = plugins.find(({ name }) => name === appName);
      plugin.jobs[0].cron = '0 10 * * *';

      await doApiPost({
        url: `/${appName}/${userId}`,
        token: appKey,
        payload: {
          tokenHint: apiKey.split('-')[0],
          token,
        },
      });

      const jobs = R.path(
        ['jobs'],
        await appController.getAppScheduledJobs({ integrationId: appName, userId }),
      );
      expect(R.head(R.project(['pluginJobId', 'cron'], jobs))).toEqual({
        pluginJobId: 'dailyReport',
        cron: '0 10 * * *',
      });
      const repeatId = crypto.createHash('sha256').update(JSON.stringify({
        pluginName: appName,
        pluginJobId: 'dailyReport',
        userId,
        hint: apiKey.split('-')[0],
      })).digest('hex');
      const repeatDefinitions = (await queue.getRepeatableJobs())
        .filter(({ id }) => id === repeatId);
      expect(repeatDefinitions).toEqual([
        expect.objectContaining({ cron: '0 10 * * *' }),
      ]);
    });
    let jobId;
    it('should be able to run a job', async () => {
      let status;
      ({ jobId, status } = await doApiPost({
        url: `/${appName}/${userId}/jobRun`,
        token: appKey,
        payload: {
          payload: {
            method: 'dailyReport',
          },
        },
      }));
      expect(jobId).toBeTruthy();
      expect(status).toBeTruthy();
    });
    it('should be able to get the status of a job', async () => {
      const url = `/${appName}/${userId}/${jobId}/jobStatus`;
      let jobStatus;
      do {
        jobStatus = await doApiGet({
          url,
          token: appKey,
          payload: {},
        });
        await global.sleep(1e3);
      } while (['waiting', 'active'].includes(jobStatus.status));
      expect(jobStatus.status).toBe('success');
      expect(jobStatus.result).toEqual({ someVal: true });
    }, 30e3);
  });
  it('should be able to get a list of all tokens related to the app', async () => {
    const { userAppKeys } = await doApiGet({
      url: `/app/tokens/${appName}`,
      token: appKey,
    });
    expect(userAppKeys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hint: apiKey.split('-')[0],
          userId,
          integrationId: appName,
        }),
      ]),
    );
  });

  describe('token and settings merge', () => {
    const hint = apiKey.split('-')[0];
    const settingsOverrideEndpoint = 'https://settings-override.example.com';

    it('getAppToken returns token with appKey payload (endpoint, apiKey)', async () => {
      // No settings created yet – token is purely from appKey.
      const body = await doApiGet({
        url: `/${appName}/${userId}/${hint}/token`,
        token: appKey,
        payload: {},
      });
      expect(body.token).toEqual(expect.objectContaining({
        endpoint: token.endpoint,
        apiKey: token.apiKey,
      }));
    });

    it('createAppSettings updates user settings for the app', async () => {
      await doApiPost({
        url: `/settings/${appName}/${userId}`,
        token: adminKey,
        payload: {
          settings: {
            endpoint: settingsOverrideEndpoint,
            onlyInSettings: true,
          },
        },
      });
    });

    it('getAppToken returns merged token with settings overriding appKey for same keys', async () => {
      const body = await doApiGet({
        url: `/${appName}/${userId}/${hint}/token`,
        token: appKey,
        payload: {},
      });
      // Settings override: endpoint from appKey is overridden by UserIntegrationSettings.settings
      expect(body.token.endpoint).toBe(settingsOverrideEndpoint);
      // Settings add new keys
      expect(body.token.onlyInSettings).toBe(true);
      // appKey-only keys still present
      expect(body.token.apiKey).toBe(token.apiKey);
    });

    it('lets an admin save a shared booking status map and preserves it during a settings update', async () => {
      const url = `/settings/${appName}/${userId}`;
      const bookingStatusMap = { CA: 'CONFIRMED', XX: 'CANCELLED' };
      await doApiPost({ url, token: adminKey, payload: { settings: { bookingStatusMap } } });
      expect((await doApiGet({ url, token: adminKey })).settings).toMatchObject({
        endpoint: settingsOverrideEndpoint,
        bookingStatusMap,
      });

      const userToken = await jwt.sign({ userId }, jwtSecret);
      await doApiPost({ url, token: userToken, payload: { settings: { onlyInSettings: false } } });
      expect((await doApiGet({ url: `/${appName}/${userId}/${hint}/token`, token: appKey })).token)
        .toMatchObject({ bookingStatusMap, onlyInSettings: false });
      const otherHint = 'other-connection';
      await doApiPost({
        url: `/${appName}/${userId}`, token: userToken,
        payload: { tokenHint: otherHint, token: { endpoint: token.endpoint, bookingStatusMap: { XX: 'QUOTE' } } },
      });
      expect((await doApiGet({ url: `/${appName}/${userId}/${otherHint}/token`, token: appKey })).token)
        .toMatchObject({ bookingStatusMap });
      const otherUserId = chance.guid();
      await doApiPost({
        url: `/${appName}/${otherUserId}`, token: adminKey,
        payload: { tokenHint: otherHint, token: { endpoint: token.endpoint, bookingStatusMap } },
      });
      expect((await doApiGet({ url: `/${appName}/${otherUserId}/${otherHint}/token`, token: adminKey })).token)
        .not.toHaveProperty('bookingStatusMap');
      await doApiPost({ url, token: userToken, payload: { settings: { bookingStatusMap: {} } }, expectStatusCode: 403 });
      await doApiPost({ url, token: adminKey, payload: { settings: { bookingStatusMap: { XX: 'won' } } }, expectStatusCode: 400 });
      await doApiDelete({ url, token: userToken });
      expect((await doApiGet({ url, token: adminKey })).settings).toEqual({ bookingStatusMap });
    });
  });
});
