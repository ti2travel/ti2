/* globals afterAll beforeEach describe expect it jest */

jest.mock('../../cache', () => ({
  beginSupplierCacheDeletion: jest.fn(),
  dropIfValue: jest.fn(),
  dropMatching: jest.fn(),
  dropProductSearch: jest.fn(),
  endSupplierCacheDeletion: jest.fn(),
  expireIfValue: jest.fn(),
  saveIfNotExists: jest.fn(),
  supplierCacheWritesActive: jest.fn(),
}));

jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../../lib/tourplanNxSupplierOptionsAndRatesStore', () => ({ getSupplierOptionsAndRatesStore: jest.fn() }));
jest.mock('../../worker/queue', () => ({ removeJob: jest.fn() }));
jest.mock('../../models', () => ({
  sequelize: {
    transaction: jest.fn(callback => callback({ LOCK: { UPDATE: 'UPDATE' } })),
  },
  User: { findOne: jest.fn() },
  UserAppKey: {
    count: jest.fn(),
    destroy: jest.fn(),
    findOne: jest.fn(),
  },
  UserIntegrationSettings: { clearOrdinarySettings: jest.fn() },
  CronJobs: { findAll: jest.fn() },
  IntegrationLifecycle: {
    create: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
  },
}));

const axios = require('axios');
const { getSupplierOptionsAndRatesStore } = require('../../lib/tourplanNxSupplierOptionsAndRatesStore');
const {
  beginSupplierCacheDeletion,
  dropIfValue,
  dropMatching,
  dropProductSearch,
  endSupplierCacheDeletion,
  expireIfValue,
  saveIfNotExists,
  supplierCacheWritesActive,
} = require('../../cache');
const { supplierCachePrefixes } = require('../../lib/tourplanNxSupplierCache');
const sqldb = require('../../models');
const { removeJob } = require('../../worker/queue');
const {
  activateCatalog,
  completeActivation,
  completeDeletion,
  deleteIntegration,
  prepareActivation,
  touchActivation,
} = require('../integrationLifecycle');

const originalEventsUrl = process.env.ti2_events2url_eventsURL;
const originalEventsAuthorization = process.env.ti2_events2url_authorization;

const lifecycleRecord = overrides => ({
  userId: 'company-a',
  integrationId: 'tourplan',
  hint: 'Desk A',
  generation: 1,
  status: 'active',
  requestId: 'request-1',
  requestedAt: new Date('2026-09-14T20:00:00.000Z'),
  updatedAt: new Date(),
  retryCount: 0,
  save: jest.fn().mockResolvedValue(),
  get: jest.fn(function get() {
    return {
      userId: this.userId,
      integrationId: this.integrationId,
      hint: this.hint,
      generation: this.generation,
      requestId: this.requestId,
      requestedAt: this.requestedAt,
      retryCount: this.retryCount,
      status: this.status,
      artifacts: this.artifacts,
    };
  }),
  ...overrides,
});

describe('integrationLifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getSupplierOptionsAndRatesStore.mockReturnValue(null);
    beginSupplierCacheDeletion.mockResolvedValue(true);
    dropIfValue.mockResolvedValue(1);
    dropMatching.mockResolvedValue(0);
    dropProductSearch.mockResolvedValue(5);
    endSupplierCacheDeletion.mockResolvedValue(1);
    expireIfValue.mockResolvedValue(true);
    saveIfNotExists.mockResolvedValue(true);
    supplierCacheWritesActive.mockResolvedValue(false);
    process.env.ti2_events2url_eventsURL = 'http://filematch.test/ti2events';
    process.env.ti2_events2url_authorization = 'Bearer service-token';
    sqldb.User.findOne.mockResolvedValue({ userId: 'company-a' });
    sqldb.UserAppKey.destroy.mockResolvedValue(1);
    sqldb.UserAppKey.findOne.mockResolvedValue({ id: 1 });
    sqldb.UserAppKey.count.mockResolvedValue(0);
    sqldb.UserIntegrationSettings.clearOrdinarySettings.mockResolvedValue(1);
    sqldb.CronJobs.findAll.mockResolvedValue([]);
    sqldb.IntegrationLifecycle.update.mockResolvedValue([1]);
    axios.post.mockResolvedValue({ data: { status: 'deleted' } });
  });

  it('cleans supplier objects after Redis and before credentials under renewed protection', async () => {
    const prefixes = supplierCachePrefixes({ url: 'https://nx.example/tenant',
      userId: 'company-a', hint: 'Live' });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({
      integrationId: 'tourplannx', hint: 'Live', artifacts: { supplierCachePrefixes: prefixes },
    }));
    const order = [];
    dropMatching.mockImplementation(async () => { order.push('redis'); return 5; });
    const deletePrefixes = jest.fn(async (savedPrefixes, assertProtection) => {
      expect(savedPrefixes).toEqual(prefixes);
      expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
      await assertProtection();
      order.push('s3');
    });
    getSupplierOptionsAndRatesStore.mockReturnValue({ checkAvailability: jest.fn(async () => {
      order.push('availability');
    }), deletePrefixes });
    sqldb.UserAppKey.destroy.mockImplementation(async () => { order.push('credentials'); return 1; });
    await deleteIntegration({ userId: 'company-a', integrationId: 'tourplannx', hint: 'Live' });
    expect(order).toEqual(['availability', 'redis', 's3', 'credentials']);
    expect(deletePrefixes).toHaveBeenCalledTimes(1);
  });

  it('keeps Redis and credentials intact when the Filematch route is not deployed', async () => {
    const prefixes = supplierCachePrefixes({ url: 'https://nx.example/tenant',
      userId: 'company-a', hint: 'Live' });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({
      integrationId: 'tourplannx', hint: 'Live', artifacts: { supplierCachePrefixes: prefixes },
    }));
    const error = Object.assign(new Error('Deploy Filematch routes before cleanup'), {
      code: 'SupplierOptionsAndRatesRouteUnavailable', status: 502,
    });
    const deletePrefixes = jest.fn();
    getSupplierOptionsAndRatesStore.mockReturnValue({
      checkAvailability: jest.fn().mockRejectedValue(error), deletePrefixes,
    });
    await expect(deleteIntegration({ userId: 'company-a', integrationId: 'tourplannx', hint: 'Live' }))
      .rejects.toBe(error);
    expect(dropProductSearch).not.toHaveBeenCalled();
    expect(dropMatching).not.toHaveBeenCalled();
    expect(deletePrefixes).not.toHaveBeenCalled();
    expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
    expect(sqldb.IntegrationLifecycle.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', artifacts: expect.objectContaining({ supplierCachePrefixes: prefixes,
        failureStage: 'TI2 supplier options and rates availability' }),
    }), expect.anything());
  });

  it('preserves credentials and retry prefixes when S3 cleanup or renewal fails', async () => {
    const prefixes = supplierCachePrefixes({ url: 'https://nx.example/tenant',
      userId: 'company-a', hint: 'Live' });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({
      integrationId: 'tourplannx', hint: 'Live', artifacts: { supplierCachePrefixes: prefixes },
    }));
    getSupplierOptionsAndRatesStore.mockReturnValue({ checkAvailability: jest.fn().mockResolvedValue(),
      deletePrefixes: async (_, assertProtection) => {
      expireIfValue.mockResolvedValue(false);
      await assertProtection();
    } });
    await expect(deleteIntegration({ userId: 'company-a', integrationId: 'tourplannx', hint: 'Live' }))
      .rejects.toMatchObject({ status: 503 });
    expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
    expect(sqldb.IntegrationLifecycle.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', artifacts: expect.objectContaining({ supplierCachePrefixes: prefixes,
        failureStage: 'TI2 supplier options and rates cleanup' }),
    }), expect.anything());
    expireIfValue.mockResolvedValue(true);
    getSupplierOptionsAndRatesStore.mockReturnValue({ checkAvailability: jest.fn().mockResolvedValue(),
      deletePrefixes: jest.fn().mockResolvedValue() });
    await expect(deleteIntegration({ userId: 'company-a', integrationId: 'tourplannx', hint: 'Live' }))
      .resolves.toMatchObject({ status: 'complete' });
  });

  afterAll(() => {
    if (originalEventsUrl === undefined) {
      delete process.env.ti2_events2url_eventsURL;
    } else {
      process.env.ti2_events2url_eventsURL = originalEventsUrl;
    }
    if (originalEventsAuthorization === undefined) {
      delete process.env.ti2_events2url_authorization;
    } else {
      process.env.ti2_events2url_authorization = originalEventsAuthorization;
    }
  });

  it('serializes a re-add behind a failed or active deletion', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({ status: 'failed' }));

    await expect(prepareActivation({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      transaction: { LOCK: { UPDATE: 'UPDATE' } },
    })).rejects.toMatchObject({ status: 409 });
  });

  it('assigns a new generation before reactivating a removed integration', async () => {
    const lifecycle = lifecycleRecord({ status: 'complete', generation: 4 });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);

    const result = await prepareActivation({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      transaction: { LOCK: { UPDATE: 'UPDATE' } },
    });

    expect(result.generation).toBe(5);
    expect(result.status).toBe('provisioning');
    expect(result.artifacts).toEqual({ requiresCatalogActivation: true });
    expect(lifecycle.save).toHaveBeenCalled();
  });

  it('cleans exact schedules, credentials, final-hint settings, and catalog state', async () => {
    const lifecycle = lifecycleRecord();
    const schedule = { bullJobId: 'repeat:exact:123', destroy: jest.fn().mockResolvedValue() };
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.CronJobs.findAll
      .mockResolvedValueOnce([schedule])
      .mockResolvedValueOnce([schedule]);

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
      deferCompletion: true,
    });

    expect(sqldb.CronJobs.findAll).toHaveBeenCalledWith({
      where: {
        userId: 'company-a',
        hint: 'Desk A',
        pluginName: 'tourplan',
      },
      transaction: expect.any(Object),
      lock: 'UPDATE',
    });
    expect(dropProductSearch).toHaveBeenCalledWith(expect.objectContaining({
      pluginName: 'tourplan',
      userId: 'company-a',
      hint: 'Desk A',
      lockOwnerToken: expect.any(String),
    }));
    expect(dropMatching).not.toHaveBeenCalled();
    expect(removeJob).toHaveBeenCalledWith('repeat:exact:123');
    expect(schedule.destroy).toHaveBeenCalled();
    expect(sqldb.UserAppKey.destroy).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        userId: 'company-a',
        integrationId: 'tourplan',
        hint: 'Desk A',
      },
    }));
    expect(sqldb.UserIntegrationSettings.clearOrdinarySettings).toHaveBeenCalledWith(
      { userId: 'company-a', integrationId: 'tourplan' }, expect.any(Object),
    );
    expect(axios.post).toHaveBeenCalledWith(
      'http://filematch.test/productSync/integration-lifecycle',
      {
        action: 'delete',
        companyId: 'company-a',
        integrationId: 'tourplan',
        hint: 'Desk A',
        generation: 2,
      },
      expect.objectContaining({
        headers: { Authorization: 'Bearer service-token' },
        timeout: expect.any(Number),
      }),
    );
    expect(result).toEqual(expect.objectContaining({
      status: 'external_cleanup',
      generation: 2,
      requestId: expect.any(String),
      retryCount: 0,
    }));
  });

  it('retries cache cleanup without completing deletion while a refresh owns the lock', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord());
    saveIfNotExists.mockResolvedValueOnce(false);

    await expect(deleteIntegration({
      userId: 'company-a', integrationId: 'tourplan', hint: 'Desk A',
    })).rejects.toMatchObject({ status: 503 });
    expect(axios.post).not.toHaveBeenCalled();
    expect(dropProductSearch).not.toHaveBeenCalled();
    expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
    expect(sqldb.IntegrationLifecycle.update).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      artifacts: expect.objectContaining({ failureStage: 'TI2 product search cache cleanup' }),
    }), expect.any(Object));

    await expect(deleteIntegration({
      userId: 'company-a', integrationId: 'tourplan', hint: 'Desk A',
    })).resolves.toMatchObject({ status: 'complete' });
  });

  it('does not report completion when Redis cache cleanup fails', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord());
    dropProductSearch.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(deleteIntegration({
      userId: 'company-a', integrationId: 'tourplan', hint: 'Desk A',
    })).rejects.toMatchObject({ status: 503 });
    expect(axios.post).not.toHaveBeenCalled();
    expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
  });

  it('blocks deletion while integration schedule provisioning is in progress', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({
      status: 'provisioning',
    }));

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    })).rejects.toMatchObject({ status: 409 });
  });

  it('recovers stale provisioning by advancing the deletion generation', async () => {
    const lifecycle = lifecycleRecord({
      status: 'provisioning',
      generation: 3,
      updatedAt: new Date(Date.now() - 10 * 60e3),
    });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    });

    expect(result).toEqual(expect.objectContaining({ generation: 4, status: 'complete' }));
    expect(axios.post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'delete', generation: 4 }),
      expect.any(Object),
    );
  });

  it('returns 404 without creating lifecycle or catalog work for an unknown hint', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(null);
    sqldb.UserAppKey.findOne.mockResolvedValue(null);

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Unknown desk',
      requestedBy: 'user-a',
    })).rejects.toMatchObject({ status: 404 });

    expect(sqldb.IntegrationLifecycle.create).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each([
    ['superseded', 409],
    ['retry', 503],
    ['unexpected', 502],
  ])('maps catalog activation status %s to HTTP %i', async (status, expectedStatus) => {
    axios.post.mockResolvedValueOnce({ data: { status } });

    await expect(activateCatalog(lifecycleRecord()))
      .rejects.toMatchObject({ status: expectedStatus });
  });

  it('maps the catalog retry HTTP response to a retryable activation error', async () => {
    axios.post.mockRejectedValueOnce({
      response: { status: 409, data: { status: 'retry', generation: 1 } },
    });

    await expect(activateCatalog(lifecycleRecord()))
      .rejects.toMatchObject({ status: 503 });
  });

  it('refuses to complete an activation after its generation loses ownership', async () => {
    sqldb.IntegrationLifecycle.update.mockResolvedValueOnce([0]);

    await expect(completeActivation(lifecycleRecord({ status: 'provisioning' })))
      .rejects.toMatchObject({
        status: 409,
        message: 'Integration save was superseded by a newer lifecycle.',
      });
  });

  it('accepts an unchanged heartbeat timestamp while the fenced activation still exists', async () => {
    sqldb.IntegrationLifecycle.update.mockResolvedValueOnce([0]);
    sqldb.IntegrationLifecycle.findOne.mockResolvedValueOnce(lifecycleRecord({
      status: 'provisioning',
    }));

    await expect(touchActivation(lifecycleRecord({ status: 'provisioning' })))
      .resolves.toBeUndefined();
  });

  it('rejects a heartbeat after its activation loses ownership', async () => {
    sqldb.IntegrationLifecycle.update.mockResolvedValueOnce([0]);
    sqldb.IntegrationLifecycle.findOne.mockResolvedValueOnce(null);

    await expect(touchActivation(lifecycleRecord({ status: 'provisioning' })))
      .rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['superseded', 409],
    ['retry', 503],
    ['unexpected', 502],
  ])('maps catalog deletion status %s to HTTP %i', async (status, expectedStatus) => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord());
    axios.post.mockResolvedValueOnce({ data: { status } });

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    })).rejects.toMatchObject({ status: expectedStatus });
  });

  it('advances the generation before deleting after a timed-out activation', async () => {
    const lifecycle = lifecycleRecord({
      status: 'failed_activation',
      generation: 3,
    });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    });

    expect(result.generation).toBe(4);
    expect(result.status).toBe('complete');
    expect(axios.post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ generation: 4 }),
      expect.any(Object),
    );
  });

  it('keeps the cleanup request identity and increments retries for incomplete work', async () => {
    const lifecycle = lifecycleRecord({
      status: 'failed',
      generation: 3,
      requestId: 'original-request',
      retryCount: 2,
    });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    });

    expect(result).toEqual(expect.objectContaining({
      generation: 3,
      requestId: 'original-request',
      retryCount: 3,
    }));
  });

  it('returns the persisted terminal state when another delete wins completion', async () => {
    const lifecycle = lifecycleRecord();
    const persisted = lifecycleRecord({
      generation: 2,
      status: 'external_cleanup',
      artifacts: { catalog: { status: 'deleted' } },
    });
    sqldb.IntegrationLifecycle.findOne
      .mockResolvedValueOnce(lifecycle)
      .mockResolvedValueOnce(persisted);
    sqldb.IntegrationLifecycle.update
      .mockResolvedValueOnce([1])
      .mockResolvedValueOnce([1])
      .mockResolvedValueOnce([0]);

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
      deferCompletion: false,
    });

    expect(result.status).toBe('external_cleanup');
  });

  it('persists completed artifact counts and the failure stage for a retry', async () => {
    const lifecycle = lifecycleRecord();
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    axios.post.mockRejectedValueOnce(new Error('catalog unavailable'));

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    })).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('product catalog cleanup'),
    });

    expect(sqldb.IntegrationLifecycle.update).toHaveBeenLastCalledWith({
      status: 'failed',
      artifacts: {
        credentials: 1,
        cacheKeys: 5,
        cronJobs: 0,
        settings: 1,
        failureStage: 'product catalog cleanup',
      },
      lastError: 'catalog unavailable',
    }, expect.any(Object));
  });

  it('records completed schedule cleanup when credential cleanup fails', async () => {
    const lifecycle = lifecycleRecord();
    const schedule = { bullJobId: 'repeat:exact:123', destroy: jest.fn().mockResolvedValue() };
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.CronJobs.findAll
      .mockResolvedValueOnce([schedule])
      .mockResolvedValueOnce([schedule]);
    sqldb.UserAppKey.destroy.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    })).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('credential and settings cleanup'),
    });

    expect(sqldb.IntegrationLifecycle.update).toHaveBeenLastCalledWith({
      status: 'failed',
      artifacts: {
        cronJobs: 1,
        cacheKeys: 5,
        failureStage: 'credential and settings cleanup',
      },
      lastError: 'database unavailable',
    }, expect.any(Object));
  });

  it('skips catalog lifecycle calls when no service is configured', async () => {
    delete process.env.ti2_events2url_eventsURL;
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord());

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    });

    expect(axios.post).not.toHaveBeenCalled();
    expect(result.artifacts.catalog).toEqual(expect.objectContaining({
      status: 'deleted',
      skipped: true,
      reason: 'catalog_lifecycle_not_configured',
    }));
  });

  it('resumes external cleanup without reopening completed TI2 stages', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({
      status: 'external_cleanup',
      generation: 2,
      requestId: 'external-request',
      artifacts: { catalog: { status: 'deleted' } },
    }));

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
      deferCompletion: true,
    });

    expect(result).toEqual(expect.objectContaining({
      status: 'external_cleanup',
      generation: 2,
      requestId: 'external-request',
    }));
    expect(sqldb.IntegrationLifecycle.update).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('finalizes the matching generation and records external cleanup artifacts', async () => {
    const lifecycle = lifecycleRecord({
      status: 'external_cleanup',
      generation: 2,
      artifacts: { credentials: 1 },
    });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);

    const result = await completeDeletion({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      generation: 2,
      requestId: 'request-1',
      externalArtifacts: { partnerMappings: 1 },
    });

    expect(lifecycle.status).toBe('complete');
    expect(lifecycle.artifacts).toEqual({
      credentials: 1,
      external: { partnerMappings: 1 },
    });
    expect(lifecycle.save).toHaveBeenCalled();
    expect(result.status).toBe('complete');
  });

  it('rejects finalization when the request no longer owns the generation', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({
      status: 'external_cleanup',
      generation: 2,
      requestId: 'request-2',
    }));

    await expect(completeDeletion({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      generation: 2,
      requestId: 'stale-request',
    })).rejects.toMatchObject({
      status: 409,
      message: 'Integration cleanup request no longer owns this generation.',
    });
  });

  it('preserves shared integration settings while another hint remains', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord());
    sqldb.UserAppKey.count.mockResolvedValue(1);

    await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    });

    expect(sqldb.UserIntegrationSettings.clearOrdinarySettings).not.toHaveBeenCalled();
  });

  it('removes Tourplan NX supplier caches before destroying the credential', async () => {
    const lifecycle = lifecycleRecord({ integrationId: 'tourplannx', hint: 'Live' });
    const credential = { token: Promise.resolve({ url: 'https://nx.example/tenant', apiKey: 'secret' }) };
    const order = [];
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.UserAppKey.findOne.mockResolvedValue(credential);
    saveIfNotExists.mockImplementation(async () => {
      order.push('lock');
      return true;
    });
    dropProductSearch.mockImplementation(async () => {
      order.push('canonical');
      return 2;
    });
    dropMatching.mockImplementation(async () => {
      order.push('supplier');
      return 4250;
    });
    sqldb.UserAppKey.destroy.mockImplementation(async () => {
      order.push('credential');
      return 1;
    });
    dropIfValue.mockImplementation(async () => {
      order.push('unlock');
      return 1;
    });

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplannx',
      hint: 'Live',
      requestedBy: 'user-a',
    });

    const prefixes = supplierCachePrefixes({
      url: 'https://nx.example/tenant',
      userId: 'company-a',
      hint: 'Live',
    });
    expect(order).toEqual(['lock', 'canonical', 'supplier', 'credential', 'unlock']);
    expect(dropMatching).toHaveBeenCalledWith({
      pluginName: 'tourplannx',
      patterns: prefixes.map(prefix => `${prefix}*`),
    });
    expect(JSON.stringify(result.artifacts)).not.toContain('https://nx.example');
    expect(JSON.stringify(result.artifacts)).not.toContain('secret');
    expect(result.artifacts.supplierCachePrefixes).toEqual(prefixes);
    expect(result.artifacts.supplierCacheKeys).toBe(4250);
  });

  it('renews the deletion locks while credential cleanup is still running', async () => {
    process.env.DELETION_LOCK_TTL_SECONDS = '1';
    const lifecycle = lifecycleRecord({ integrationId: 'tourplannx', hint: 'Live' });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.UserAppKey.findOne.mockResolvedValue({
      token: Promise.resolve({ url: 'https://nx.example/tenant' }),
    });
    let callsBeforeCleanup = 0;
    sqldb.UserAppKey.destroy.mockImplementation(() => new Promise(resolve => {
      callsBeforeCleanup = expireIfValue.mock.calls.length;
      setTimeout(() => resolve(1), 1200);
    }));

    try {
      await deleteIntegration({
        userId: 'company-a',
        integrationId: 'tourplannx',
        hint: 'Live',
      });
      expect(expireIfValue.mock.calls.length).toBeGreaterThan(callsBeforeCleanup);
      const renewedKeys = expireIfValue.mock.calls
        .slice(callsBeforeCleanup)
        .map(([call]) => call.key);
      expect(renewedKeys).toEqual(expect.arrayContaining([
        expect.stringContaining(':lock'),
        expect.stringContaining(':deletion'),
      ]));
    } finally {
      delete process.env.DELETION_LOCK_TTL_SECONDS;
    }
  });

  it('retries removal when deletion protection is lost during credential cleanup', async () => {
    process.env.DELETION_LOCK_TTL_SECONDS = '1';
    const lifecycle = lifecycleRecord({ integrationId: 'tourplannx', hint: 'Live' });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.UserAppKey.findOne.mockResolvedValue({
      token: Promise.resolve({ url: 'https://nx.example/tenant' }),
    });
    let calls = 0;
    expireIfValue.mockImplementation(async () => {
      calls += 1;
      return calls <= 2;
    });
    sqldb.UserAppKey.destroy.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(1), 1200)),
    );

    try {
      await expect(deleteIntegration({
        userId: 'company-a',
        integrationId: 'tourplannx',
        hint: 'Live',
      })).rejects.toMatchObject({
        status: 503,
        message: 'A product refresh is still running. Retry removal shortly.',
      });
      expect(sqldb.UserAppKey.destroy).toHaveBeenCalled();
      expect(sqldb.IntegrationLifecycle.update).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed' }),
        expect.any(Object),
      );
    } finally {
      delete process.env.DELETION_LOCK_TTL_SECONDS;
    }
  });

  it('keeps the credential while a search can still write supplier caches', async () => {
    const lifecycle = lifecycleRecord({ integrationId: 'tourplannx', hint: 'Live' });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.UserAppKey.findOne.mockResolvedValue({
      token: Promise.resolve({ url: 'https://nx.example/tenant' }),
    });
    supplierCacheWritesActive.mockResolvedValueOnce(true);

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplannx',
      hint: 'Live',
    })).rejects.toMatchObject({
      status: 503,
      message: 'A search is still writing cached data. Retry removal shortly.',
    });

    expect(dropProductSearch).not.toHaveBeenCalled();
    expect(dropMatching).not.toHaveBeenCalled();
    expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
    expect(endSupplierCacheDeletion).toHaveBeenCalledWith(expect.objectContaining({
      pluginName: 'tourplannx',
      userId: 'company-a',
      hint: 'Live',
      ownerToken: expect.any(String),
    }));
  });

  it('keeps the credential while a refresh lock blocks supplier-cache deletion', async () => {
    const lifecycle = lifecycleRecord({ integrationId: 'tourplannx', hint: 'Live' });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.UserAppKey.findOne.mockResolvedValue({
      token: Promise.resolve({ url: 'https://nx.example/tenant' }),
    });
    dropProductSearch.mockResolvedValueOnce(-1);

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplannx',
      hint: 'Live',
    })).rejects.toMatchObject({ status: 503 });

    expect(dropMatching).not.toHaveBeenCalled();
    expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
    expect(sqldb.IntegrationLifecycle.update).toHaveBeenCalledWith(expect.objectContaining({
      artifacts: expect.objectContaining({
        supplierCachePrefixes: supplierCachePrefixes({
          url: 'https://nx.example/tenant',
          userId: 'company-a',
          hint: 'Live',
        }),
      }),
    }), expect.any(Object));
  });

  it('deletes stored Tourplan NX supplier caches after the credential row is gone', async () => {
    const prefixes = supplierCachePrefixes({
      url: 'https://nx.example/tenant',
      userId: 'company-a',
      hint: 'Live',
    });
    const lifecycle = lifecycleRecord({
      integrationId: 'tourplannx',
      hint: 'Live',
      status: 'failed',
      artifacts: { supplierCachePrefixes: prefixes, credentials: 1 },
    });
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.UserAppKey.findOne.mockResolvedValue(null);
    dropMatching.mockResolvedValue(3);

    await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplannx',
      hint: 'Live',
      requestedBy: 'user-a',
    });

    expect(dropMatching).toHaveBeenCalledWith({
      pluginName: 'tourplannx',
      patterns: prefixes.map(prefix => `${prefix}*`),
    });
    expect(sqldb.UserAppKey.findOne).not.toHaveBeenCalled();
  });

  it('stops before deleting the credential when the refresh lock disappears', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord());
    expireIfValue.mockResolvedValueOnce(false);

    await expect(deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
    })).rejects.toMatchObject({ status: 503 });

    expect(sqldb.UserAppKey.destroy).not.toHaveBeenCalled();
    expect(dropIfValue).toHaveBeenCalled();
  });

  it('removes an integration when its stored credential cannot be decoded', async () => {
    const lifecycle = lifecycleRecord({ integrationId: 'tourplannx', hint: 'Live' });
    const corrupted = new Error('Stored integration token is invalid. Please re-save credentials.');
    corrupted.name = 'CorruptedTokenError';
    corrupted.code = 'CORRUPTED_TOKEN';
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.UserAppKey.findOne.mockResolvedValue({
      get token() {
        return Promise.reject(corrupted);
      },
    });

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplannx',
      hint: 'Live',
      requestedBy: 'user-a',
    });

    expect(result.status).toBe('complete');
    expect(dropMatching).not.toHaveBeenCalled();
    expect(sqldb.UserAppKey.destroy).toHaveBeenCalled();
    expect(result.artifacts.supplierCachePrefixes).toBeUndefined();
  });

  it('keeps a legacy shared Bull schedule while another database reference remains', async () => {
    const lifecycle = lifecycleRecord();
    const schedule = { bullJobId: 'repeat:shared:123', destroy: jest.fn().mockResolvedValue() };
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycle);
    sqldb.CronJobs.findAll
      .mockResolvedValueOnce([schedule])
      .mockResolvedValueOnce([schedule, { bullJobId: schedule.bullJobId }]);

    await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    });

    expect(removeJob).not.toHaveBeenCalled();
    expect(schedule.destroy).toHaveBeenCalled();
  });

  it('returns a completed tombstone without repeating downstream cleanup', async () => {
    sqldb.IntegrationLifecycle.findOne.mockResolvedValue(lifecycleRecord({
      status: 'complete',
      generation: 2,
    }));

    const result = await deleteIntegration({
      userId: 'company-a',
      integrationId: 'tourplan',
      hint: 'Desk A',
      requestedBy: 'user-a',
    });

    expect(result.status).toBe('complete');
    expect(removeJob).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });
});
