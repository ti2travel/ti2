const jwt = require('jsonwebtoken');
const { omit } = require('ramda');
const assert = require('assert');
const { Umzug, SequelizeStorage } = require('umzug');
const path = require('path');
const Sequelize = require('sequelize');
const fs = require('fs'); // Changed to synchronous fs for initial load
const crypto = require('crypto');
const yaml = require('js-yaml');
const bb = require('bluebird');
const R = require('ramda');
const integrationLifecycle = require('../services/integrationLifecycle');
const {
  createCredentialClient,
  redactCredentialError,
  stripUntrustedSessionFlags,
  stripUntrustedSessionFlagsDeep,
} = require('../lib/credential-request');
const { isSessionValidationPost, containsCredentials } = require('../lib/request-body-summary');
const { requestOrganicCatalogRefresh } = require('../lib/organicCatalogRefresh');
const { isBookingStatusMap, readBookingStatusMap, signBookingStatusMap } = require('../lib/booking-status');

// Load OpenAPI schema
let openApiSchema = null;
try {
  const schemaPath = path.join(__dirname, '..', 'api.yml'); // Assuming api.yml is in the parent directory of controllers
  const schemaFile = fs.readFileSync(schemaPath, 'utf8');
  openApiSchema = yaml.load(schemaFile);
} catch (e) {
  console.error('Failed to load OpenAPI schema:', e);
  // Handle error appropriately, perhaps by preventing the app from starting
  // or by using a default empty schema to prevent crashes later.
  // For now, we'll let it potentially crash if openApiSchema is null and accessed.
}

const sqldb = require('../models');
const {
  queue,
  addJob,
  jobStatus,
  removeJob,
} = require('../worker/queue');

const { env: { jwtSecret } } = process;

const jwtEncode = async (req, res, next) => {
  try {
    const value = await jwt.sign(req.body, `${req.appRecord.name}.${jwtSecret}`);
    return res.json({ value });
  } catch (err) {
    return next(err);
  }
};

const tokenTemplate = async (req, res, next) => {
  const {
    params: {
      appKey: pluginName,
    },
  } = req;
  try {
    const thePlugin = req.app.plugins.find(({ name }) => name === pluginName);
    assert(thePlugin);
    const safeRegExp = el => {
      if (!el || !(el.regExp instanceof RegExp)) {
        return el;
      }

      return {
        ...el,
        regExp: {
          flags: el.regExp.flags,
          source: el.regExp.source,
        },
      };
    };
    const template = R.map(safeRegExp, {
      ...thePlugin.tokenTemplate(),
      // ttlProducts and doNotCallPluginForProducts are being used at ti2 level
      // hence we should just by default allow them for all ti2 plugins
      ttlForProducts: {
        type: 'number',
        regExp: /.+/,
        default: 60 * 60 * 24 * 7, // 7 days; weekly full product catalog refresh
      },
      doNotCallPluginForProducts: {
        type: 'boolean',
        regExp: /.+/,
        default: false,
      },
      productSearchOmitServiceCodes: {
        type: 'text',
        regExp: /^[\sA-Za-z0-9,]*$/,
        default: '',
        description: 'Service codes that every product search for this integration must omit',
      },
      ...(pluginName === 'tourplan' ? {
        productSearchPickupPointsRequired: {
          type: 'boolean',
          default: false,
          description: 'Request pickup and dropoff points for every product search on this integration',
        },
      } : {}),
    });
    return res.json({ template });
  } catch (err) {
    return next(err);
  }
};

const createAppToken = async (req, res, next) => {
  const {
    body: {
      tokenHint: hint,
      token: appKey,
    },
    params: {
      app: integrationId,
      userId,
    },
  } = req;
  let transaction;
  let lifecycle;
  try {
    let parsedAppKey = appKey;
    if (typeof appKey === 'string') {
      try {
        parsedAppKey = JSON.parse(appKey);
      } catch (err) {
        return next({ status: 400, message: 'Token must be a valid JSON object' });
      }
    }
    if (!parsedAppKey || typeof parsedAppKey !== 'object' || Array.isArray(parsedAppKey)) {
      return next({ status: 400, message: 'Token must be a valid JSON object' });
    }
    const payload = {
      integrationId,
      userId,
      hint,
      appKey: parsedAppKey,
    };
    await sqldb.User.findOrCreate({ where: { userId }, defaults: { userId } });

    transaction = await sqldb.sequelize.transaction();
    await sqldb.User.findOne({
      where: { userId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    lifecycle = await integrationLifecycle.prepareActivation({
      userId,
      integrationId,
      hint,
      transaction,
    });
    const integrationCount = await sqldb.UserAppKey.count({
      where: { userId },
      transaction,
    });
    const isFirstIntegration = integrationCount === 0;
    // Replacing an existing app/hint is an update, never a first integration.
    const userAppKeyDup = await sqldb.UserAppKey.findOne({
      where: { userId, integrationId, hint },
      transaction,
    });
    payload.configuration = {
      ...(userAppKeyDup && userAppKeyDup.configuration),
      ...R.pathOr({}, ['configuration'], parsedAppKey),
    };
    if (R.has('scheduledProductSyncEnabled', payload.configuration)) {
      payload.configuration.scheduledProductSyncEnabled = payload.configuration.scheduledProductSyncEnabled === true;
    }
    if (!Object.keys(payload.configuration).length) payload.configuration = null;
    if (userAppKeyDup) await userAppKeyDup.destroy({ transaction });
    const newAppKey = await sqldb.UserAppKey.create(payload, { transaction });
    try {
      await transaction.commit();
    } catch (commitErr) {
      // Sequelize marks failed commits as finished, so a rollback would mask the original error.
      transaction = null;
      throw commitErr;
    }
    transaction = null;

    const responsePayload = {
      value: newAppKey.get('id').toString(),
      isFirstIntegration,
    };

    // Credential persistence is already committed, but cron provisioning must
    // remain caller-visible so missing scheduled functionality is not silent.
    try {
      const integrationPlugins = req.app.plugins.filter(plugin => plugin.name === integrationId);
      await bb.each(integrationPlugins, async plugin => {
        if (!Array.isArray(plugin.jobs)) return;
        const validJobs = plugin.jobs.filter(job => Boolean(job.cron) && Boolean(job.method));
        await bb.each(validJobs, async job => {
          const where = {
            pluginName: plugin.name,
            pluginJobId: job.method,
            userId,
            hint,
            cron: job.cron,
          };
          const existing = await sqldb.CronJobs.findOne({
            where: R.omit(['cron'], where),
          });
          const jobPayload = {
            ...where,
            ...job.payload,
          };
          const jobParams = {
            ...(job.cron ? {
              repeat: {
                cron: job.cron,
              },
            } : {}),
            ...(job.params || {}),
            jobId: crypto.createHash('sha256').update(JSON.stringify({
              pluginName: plugin.name,
              pluginJobId: job.method,
              userId,
              hint,
            })).digest('hex'),
            removeOnComplete: false,
          };
          if (existing) {
            if (existing.cron !== job.cron) {
              await removeJob(existing.bullJobId);
              const rawBullJobId = await addJob(jobPayload, jobParams);
              existing.bullJobId = (rawBullJobId && typeof rawBullJobId === 'object'
                && rawBullJobId.id) ? rawBullJobId.id : rawBullJobId;
              existing.cron = job.cron;
              await existing.save();
            } else {
              const bullJob = await queue.getJob(existing.bullJobId);
              if (!bullJob) {
                const rawBullJobId = await addJob(jobPayload, jobParams);
                existing.bullJobId = (rawBullJobId && typeof rawBullJobId === 'object'
                  && rawBullJobId.id) ? rawBullJobId.id : rawBullJobId;
                await existing.save();
              }
            }
          } else {
            const rawBullJobId = await addJob(jobPayload, jobParams);
            const actualBullJobId = (rawBullJobId && typeof rawBullJobId === 'object'
              && rawBullJobId.id) ? rawBullJobId.id : rawBullJobId;
            await sqldb.CronJobs.create({ ...where, bullJobId: actualBullJobId });
          }
        });
      });
    } catch (cronErr) {
      console.error('Unable to configure integration cron jobs after save', cronErr);
      throw cronErr;
    }

    await integrationLifecycle.touchActivation(lifecycle);
    if (R.pathOr(false, ['artifacts', 'requiresCatalogActivation'], lifecycle)) {
      await integrationLifecycle.activateCatalog(lifecycle);
    }
    await integrationLifecycle.completeActivation(lifecycle);

    return res.json(responsePayload);
  } catch (err) {
    if (transaction && !transaction.finished) {
      try {
        await transaction.rollback();
      } catch (rollbackErr) {
        console.error('Unable to roll back integration credential transaction', rollbackErr);
      }
    }
    if (lifecycle && (!transaction || transaction.finished)) {
      try {
        await integrationLifecycle.failActivation(lifecycle, err);
      } catch (lifecycleErr) {
        console.error('Unable to record integration activation failure', lifecycleErr);
      }
    }
    return next(err);
  }
};

const updateAppToken = async (req, res, next) => {
  const {
    body: {
      configuration,
      hint,
    },
    params: {
      app: integrationId,
      userId,
    },
  } = req;
  // check if the user exists
  const userRecord = await sqldb.User.findOne({ where: { userId } });
  if (!userRecord) return next({ status: 404, message: 'User does not exists' });
  await sqldb.UserAppKey.update({
    configuration,
  }, {
    where: {
      integrationId,
      userId,
      hint,
    },
    raw: true,
  });
  return res.json({ message: `${hint} updated ` });
};

const deleteAppToken = async (req, res, next) => {
  const {
    body: {
      tokenHint: hint,
      deferCompletion = false,
    },
    params: {
      app: integrationId,
      userId,
    },
  } = req;
  try {
    if (typeof hint !== 'string' || hint.length === 0 || hint.length > 256) {
      return next({ status: 400, message: 'A valid tokenHint is required' });
    }
    const userRecord = await sqldb.User.findOne({ where: { userId } });
    if (!userRecord) return next({ status: 404, message: 'User does not exists' });
    const result = await integrationLifecycle.deleteIntegration({
      userId,
      integrationId,
      hint,
      requestedBy: R.pathOr('api', ['auth', 'subject'], req),
      deferCompletion,
    });
    return res.json({
      message: result.status === 'external_cleanup'
        ? 'Integration cleanup is awaiting external finalization.'
        : 'Integration cleanup complete.',
      cleanup: result,
    });
  } catch (err) {
    return next(err);
  }
};

const finalizeIntegrationCleanup = async (req, res, next) => {
  const {
    body: {
      tokenHint: hint,
      generation,
      requestId,
      artifacts,
    },
    params: {
      app: integrationId,
      userId,
    },
  } = req;
  try {
    if (typeof hint !== 'string' || hint.length === 0 || hint.length > 256) {
      return next({ status: 400, message: 'A valid tokenHint is required' });
    }
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) {
      return next({ status: 400, message: 'A valid requestId is required' });
    }
    const cleanup = await integrationLifecycle.completeDeletion({
      userId,
      integrationId,
      hint,
      generation,
      requestId,
      externalArtifacts: artifacts,
    });
    return res.json({ message: 'Integration cleanup finalized.', cleanup });
  } catch (err) {
    return next(err);
  }
};

const validateAppToken = plugins => async (req, res, next) => {
  const {
    axios,
    body: {
      tokenHint: hint,
    },
    params: {
      app: appKey,
      userId,
    },
  } = req;
  try {
    const app = plugins.find(({ name }) => name === appKey);
    assert(app, `could not find the app ${appKey}`);
    const userAppKeys = await sqldb.UserAppKey.findOne({
      where: {
        userId,
        integrationId: appKey,
        ...(hint ? { hint } : {}),
      },
    });
    assert(userAppKeys, 'could not find the app key');
    const token = await userAppKeys.token;
    assert(app.validateToken, `could not find the validateToken method for ${appKey}`);
    const valid = await app.validateToken({
      axios: isSessionValidationPost(req) ? createCredentialClient(app, req.requestId) : axios,
      token,
      payload: stripUntrustedSessionFlags(req.body),
      userId: appKey === 'tourplannx' ? userAppKeys.userId : userId,
      hint: appKey === 'tourplannx' ? userAppKeys.hint : hint,
      requestId: req.requestId,
    });
    if (appKey === 'tourplannx' && valid === true && req.body.sessionRequired === true) {
      const refreshToken = jwt.sign({ userId: userAppKeys.userId }, jwtSecret, { expiresIn: '1h' });
      requestOrganicCatalogRefresh({
        app,
        appKey,
        userId: userAppKeys.userId,
        hint: userAppKeys.hint,
        token,
        configuration: userAppKeys.configuration,
        requestId: req.requestId,
        headers: { authorization: `Bearer ${refreshToken}` },
        credentials: req.body.credentials,
        sessionValidated: true,
      }).catch(err => {
        console.error(
          '[organic-refresh] session validation refresh failed',
          R.pathOr('unknown', ['message'], err),
        );
      });
    }
    return res.json({ valid });
  } catch (err) {
    return next(isSessionValidationPost(req)
      ? redactCredentialError(err, 'Session validation request failed', { provider: appKey }) : err);
  }
};

const getAffiliates = plugins => async (req, res, next) => {
  const {
    axios,
    params: { appKey, userId, hint },
    body: payload,
  } = req;
  try {
    const app = plugins.find(({ name }) => name === appKey);
    assert(app, `could not find the app ${appKey}`);
    const userAppKeys = await sqldb.UserAppKey.findOne({
      where: {
        userId,
        integrationId: appKey,
        ...(hint ? { hint } : {}),
      },
    });
    assert(userAppKeys, 'could not find the app key');
    const token = await userAppKeys.token;
    assert(app.getAffiliates, `could not find the getAffiliates method for ${appKey}`);
    const retVal = await app.getAffiliates({
      axios,
      token,
      requestId: req.requestId,
      payload,
    });
    return res.json(retVal);
  } catch (err) {
    return next(err);
  }
};

const listAppTokens = async (req, res, next) => {
  const { params: { app: integrationId } } = req;
  try {
    const userAppKeys = (await sqldb.UserAppKey.findAll({ where: { integrationId } }))
      .map(userAppKey => userAppKey.dataValues);
    return res.json({ userAppKeys: userAppKeys.map(userAppKey => omit(['appKey', 'id', 'token'], userAppKey)) });
  } catch (err) {
    return next(err);
  }
};

const migrateApp = async ({ integrationId, action }) => {
  const { sequelize } = sqldb;
  assert(integrationId);
  assert(action);
  const migrationsPath = path.join(
    __dirname,
    '../',
    '../',
    integrationId,
    'migrations',
  );
  try {
    await fs.promises.access(migrationsPath);
  } catch (err) {
    throw Error(`Could not find any migrations for ${integrationId} on ${migrationsPath}`);
  }
  const umzug = new Umzug({
    migrations: {
      glob: `${migrationsPath}/*.js`,
      resolve: ({ name, path: migPath, context }) => {
        const migration = require(migPath);
        return {
          name,
          up: async () => migration.up(context, Sequelize),
          down: async () => migration.down(context, Sequelize),
        };
      },
    },
    context: sequelize.getQueryInterface(),
    storage: new SequelizeStorage({
      sequelize,
      tableName: `SequelizeMeta-${integrationId}`,
    }),
    logger: console,
  });
  if (action === 'migrate') {
    return umzug.up();
  }
  if (action === 'revert') {
    return umzug.down({ to: 0 });
  }
  throw Error('No recognized action');
};

const getAppScheduledJobs = async ({
  integrationId,
  userId,
}) => {
  const where = R.reject(R.isNil)({
    pluginName: integrationId,
    userId,
  });
  const jobs = await sqldb.CronJobs.findAll({
    where,
    raw: true,
  });
  return { jobs };
};

const isDeclaredPluginJobMethod = (plugin, method) => (
  typeof method === 'string'
  && method.length > 0
  && !method.startsWith('_')
  && Array.isArray(plugin && plugin.jobs)
  && plugin.jobs.some(job => job && job.method === method)
);

const runAppJob = plugins => async (req, res, next) => {
  const {
    body: {
      payload: rawPayload,
      jobParams,
    },
    params: {
      app: pluginName,
      hint,
      userId,
    },
  } = req;
  try {
    if (containsCredentials(rawPayload)) {
      return res.status(400).json({ message: 'Job payloads must not contain credentials' });
    }
    const payload = stripUntrustedSessionFlagsDeep(rawPayload);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ message: 'Invalid job payload' });
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'type')
      || Object.prototype.hasOwnProperty.call(payload, 'methodName')
      || (payload.payload && typeof payload.payload === 'object'
        && Object.prototype.hasOwnProperty.call(payload.payload, 'methodName'))) {
      return res.status(403).json({ message: 'Job type override is not allowed' });
    }
    const method = payload.method;
    const plugin = Array.isArray(plugins)
      ? plugins.find(item => item && item.name === pluginName)
      : null;
    if (!plugin) {
      return res.status(404).json({ message: 'Plugin not found' });
    }
    if (!isDeclaredPluginJobMethod(plugin, method)) {
      return res.status(403).json({ message: 'Job method is not allowed' });
    }
    const innerPayload = payload.payload && typeof payload.payload === 'object'
      ? payload.payload
      : undefined;
    const bullJobId = await addJob({
      type: 'plugin',
      source: 'jobRun',
      method,
      ...(innerPayload ? { payload: innerPayload } : {}),
      pluginName,
      hint,
      userId,
    }, jobParams);
    assert(bullJobId);
    return res.json(await jobStatus({ jobId: bullJobId }));
  } catch (err) {
    return next(err);
  }
};

const getJobStatus = async (req, res, next) => {
  const {
    params: {
      jobId,
    },
  } = req;
  try {
    const returnValue = await jobStatus({ jobId });
    return res.json(returnValue);
  } catch (err) {
    return next(err);
  }
};

const changeAppSettings = (userId, change) => sqldb.sequelize.transaction(async transaction => {
  const user = await sqldb.User.findOne({ where: { userId }, transaction, lock: transaction.LOCK.UPDATE });
  if (!user) throw Object.assign(new Error('User does not exist'), { status: 404 });
  return change(transaction);
});

const createAppSettings = async (req, res, next) => {
  const {
    params: {
      appKey: integrationId,
      userId,
    },
  } = req;
  const settings = R.path(['body', 'settings'], req);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return res.status(400).json({ message: 'Send a settings object' });
  }
  try {
    const hasStatusMap = R.has('bookingStatusMap', settings);
    if (hasStatusMap && R.path(['auth', 'subject'], req) !== 'admin') {
      return res.status(403).json({ message: 'Only a TI2 admin can change the booking status map' });
    }
    if (hasStatusMap && (Object.keys(settings).length !== 1 || !isBookingStatusMap(settings.bookingStatusMap))) {
      return res.status(400).json({ message: 'Send the booking status map by itself with valid status values' });
    }
    await sqldb.User.findOrCreate({ where: { userId }, defaults: { userId } });
    const where = { userId, integrationId };
    await changeAppSettings(userId, async transaction => {
      const row = await sqldb.UserIntegrationSettings.findOne({ where, transaction });
      const saved = row ? row.settings : {};
      const nextSettings = hasStatusMap ? {
        ...saved,
        bookingStatusMap: signBookingStatusMap(row || where, settings.bookingStatusMap),
      }
        : { ...settings, ...R.pick(['bookingStatusMap'], saved) };
      if (row) {
        await row.update({ settings: nextSettings }, { transaction });
      } else {
        await sqldb.UserIntegrationSettings.create({ userId, integrationId, settings: nextSettings }, { transaction });
      }
    });
    return res.json({ success: true });
  } catch (err) {
    console.log(err.stack);
    return next(err);
  }
};

const deleteAppSettings = async (req, res, next) => {
  const {
    params: {
      appKey: integrationId,
      userId,
    },
  } = req;
  try {
    const count = await changeAppSettings(userId, transaction =>
      sqldb.UserIntegrationSettings.clearOrdinarySettings({ userId, integrationId }, transaction));
    if (count === 0) return next({ status: 404, message: 'Settings not found' });
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
};

const getAppSettings = async (req, res, next) => {
  const {
    params: {
      appKey: integrationId,
      userId,
    },
  } = req;
  // check if the user exists
  const userRecord = await sqldb.User.findOne({ where: { userId } });
  if (!userRecord) return next({ status: 404, message: 'User does not exists' });
  const userIntegrationSettings = await sqldb.UserIntegrationSettings.findOne({
    where: { userId, integrationId },
  });
  if (!userIntegrationSettings) {
    return res.json({ settings: {} });
  }
  const { bookingStatusMap: storedStatusMap, ...settings } = userIntegrationSettings.settings || {};
  if (R.path(['auth', 'subject'], req) === 'admin') {
    const bookingStatusMap = readBookingStatusMap(userIntegrationSettings, storedStatusMap);
    if (bookingStatusMap) settings.bookingStatusMap = bookingStatusMap;
  }
  return res.json({ settings });
};

const getAppToken = async (req, res, next) => {
  const {
    params: {
      app: integrationId,
      userId,
      hint,
    },
  } = req;
  try {
    // check if the user exists
    const userRecord = await sqldb.User.findOne({ where: { userId } });
    if (!userRecord) return next({ status: 404, message: 'User does not exists' });
    const userAppKey = await sqldb.UserAppKey.findOne({
      where: {
        userId,
        integrationId,
        ...(hint ? { hint } : {}),
      },
    });
    if (!userAppKey) {
      return next({ status: 404, message: `User integration is not found for ${integrationId}:${userId}:${hint}` });
    }
    return res.json({ token: await userAppKey.token });
  } catch (err) {
    return next(err);
  }
};

const createCronjob = async (req, res, next) => {
  const {
    params: {
      userId,
    },
    body: {
      method,
      url,
      cron,
      callbackUrl,
      body,
      removeOnComplete,
    },
  } = req;

  let transaction;

  try {
    // Validate required fields
    if (!method || !url || !cron) {
      const error = new Error('method, url, and cron are required fields');
      error.status = 400;
      throw error;
    }

    // Validate URL path
    const validUrlPattern = /^\/[\w\-\/\.]+$/;
    if (!validUrlPattern.test(url)) {
      const error = new Error('Invalid URL path');
      error.status = 400;
      throw error;
    }
  
    // Helper function to find a matching path in the OpenAPI schema
    const findMatchingOpenApiPath = (requestUrl, schemaPaths) => {
      if (!schemaPaths) return null;
      for (const schemaPathKey in schemaPaths) {
        // Convert schemaPathKey to a regex: e.g., /products/{id} -> ^/products/[^/]+$
        const regexPattern = '^' + schemaPathKey.replace(/{[^}]+}/g, '[^/]+') + '$';
        const regex = new RegExp(regexPattern);
        if (regex.test(requestUrl)) {
          return schemaPathKey; // Return the original schema path key
        }
      }
      return null;
    };

    const matchedSchemaPathKey = findMatchingOpenApiPath(url, openApiSchema ? openApiSchema.paths : null);

    // Validate URL and method against OpenAPI schema
    if (!openApiSchema || !matchedSchemaPathKey || !openApiSchema.paths[matchedSchemaPathKey][method.toLowerCase()]) {
      const errorMessage = openApiSchema && openApiSchema.paths ?
        `Invalid URL ('${url}') or method ('${method}') combination not found in API schema, or schema path not matched.` :
        'API schema not loaded, cannot validate URL and method.';
      const error = new Error(errorMessage);
      error.status = 400;
      throw error;
    }

    // Create a user token for the job test
    const jobToken = jwt.sign({ userId }, process.env.jwtSecret);

    // Start transaction
    transaction = await sqldb.sequelize.transaction();

    // Create job in database
    const cronJobData = {
      userId,
      // bullJobId will be set by the hook
      cron,
      method,
      url,
      token: jobToken,
      body: { // Ensure body includes callbackUrl if present, or is an empty object if body is null/undefined
        ...(body || {}),
        ...(callbackUrl ? { callbackUrl } : {}),
      },
      removeOnComplete: removeOnComplete || false, // Ensure it defaults to false if not provided
    };
    
    const cronJob = await sqldb.ApiCronJobs.create(cronJobData, { transaction });

    await transaction.commit();
    // The cronJob instance returned here should have bullJobId populated by the hook
    return res.json(R.omit(['token'], cronJob.get({ plain:true })));
  } catch (err) {
    if (transaction) await transaction.rollback();
    // No need to manually cleanup bullJobId here.
    // If hook failed, transaction is rolled back by the hook re-throwing,
    // or by create itself failing.
    // If create itself failed before hook, no bull job was created.
    return next(err);
  }
};

const listCronjobs = async (req, res, next) => {
  const {
    params: {
      userId,
    },
  } = req;

  try {
    // Get all jobs from Bull queue
    const bullJobs = await queue.getJobs(['active', 'wait', 'delayed']);
    const bullJobIds = new Set(bullJobs.map(job => job.id));

    // Get repeatable jobs
    const repeatableJobs = await queue.getRepeatableJobs();
    const repeatablePatterns = new Set(repeatableJobs.map(job => job.cron));

    // Get jobs from database
    const jobs = await sqldb.ApiCronJobs.findAll({
      where: {
        userId,
      },
      attributes: { exclude: ['token'] },
      raw: true,
    });

    // Add inQueue status to jobs
    const jobsWithStatus = jobs.map(job => {
      const jobIdParts = job.bullJobId.split(':');
      const isRepeatJob = jobIdParts[0] === 'repeat';
      let isInQueue = false;

      if (isRepeatJob) {
        isInQueue = repeatablePatterns.has(job.cron);
      } else {
        isInQueue = bullJobIds.has(job.bullJobId);
      }
      return { ...job, inQueue: isInQueue };
    });

    return res.json({ jobs: jobsWithStatus });
  } catch (err) {
    return next(err);
  }
};

const deleteCronjob = async (req, res, next) => {
  const {
    params: {
      userId,
      id, // Changed from jobId to id
    },
  } = req;

  // Extract token from Authorization header
  const getToken = (req) => {
    if (
      !req.header('Authorization') ||
      req.header('Authorization').substring(0, 7) !== 'Bearer '
    ) return null;
    return req.header('Authorization').split(' ')[1];
  };
  
  const token = getToken(req);
  let transaction; // Add transaction variable for deleteCronjob

  try {
    // Check if user is admin
    const isAdmin = token === process.env.adminKey;

    // For non-admin users, verify token
    if (!isAdmin) {
      try {
        const decoded = jwt.verify(token, process.env.jwtSecret);
        // Verify userId in token matches requested userId
        if (!decoded || !decoded.userId || decoded.userId !== userId) {
          throw new Error('User ID mismatch');
        }
      } catch (err) {
        return res.status(403).json({
          status: 403,
          message: 'Forbidden'
        });
      }
    }

    // Find the cronjob in the database
    const cronJob = await sqldb.ApiCronJobs.findOne({
      where: {
        userId,
        id, // Changed from bullJobId to id
      },
    });

    // If cronjob doesn't exist, return 404
    if (!cronJob) {
      const error = new Error('Cronjob not found');
      error.status = 404;
      return next(error);
    }

    // For non-admin users, verify ownership of the cronjob
    if (!isAdmin && userId !== cronJob.userId) {
      return res.status(403).json({
        status: 403,
        message: 'Forbidden'
      });
    }

    // Start transaction
    transaction = await sqldb.sequelize.transaction();

    // Remove from database. The beforeDestroy hook in ApiCronJobs model
    // will handle removing the job from the Bull queue.
    // Pass the transaction to ensure atomicity.
    // The destroy operation will only succeed if the beforeDestroy hook (including removeJob) succeeds.
    const destroyedRows = await sqldb.ApiCronJobs.destroy({
      where: {
        // id, // cronJob instance is already fetched and verified
        id: cronJob.id, // Use the id from the fetched cronJob instance
        userId: cronJob.userId, // Ensure we are deleting the correct user's job
      },
      transaction, // Pass transaction to destroy
    });

    // It's good practice to check if any rows were actually deleted,
    // though in this flow, cronJob existence is checked prior.
    if (destroyedRows === 0) {
        // This case should ideally not be reached if cronJob was found
        if (transaction) await transaction.rollback();
        const error = new Error('Cronjob not found for deletion, though it was fetched prior.');
        error.status = 404; // Or 500 for internal inconsistency
        return next(error);
    }
    
    await transaction.commit();
    // Return success response
    return res.json({ success: true });
  } catch (err) {
    if (transaction) await transaction.rollback(); // Rollback transaction on error
    // Pass along errors with status
    if (err.status) {
      return next(err);
    }
    
    // Otherwise, create a generic 500 error
    const error = new Error(err.message || 'Internal Server Error');
    error.status = 500;
    return next(error); // Changed from next(err) to next(the new error object) for consistency
  }
};

module.exports = plugins => ({
  createAppToken,
  getAppToken,
  createAppSettings,
  getAppSettings,
  updateAppToken,
  deleteAppToken,
  finalizeIntegrationCleanup,
  deleteAppSettings,
  getAppScheduledJobs,
  getJobStatus,
  jwtEncode,
  listAppTokens,
  migrateApp,
  runAppJob: runAppJob(plugins),
  tokenTemplate,
  validateAppToken: validateAppToken(plugins),
  getAffiliates: getAffiliates(plugins),
  createCronjob,
  deleteCronjob,
  listCronjobs,
});
