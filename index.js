const express = require('express');
const compression = require('compression');
const createMiddleware = require('swagger-express-middleware');
const { connector } = require('swagger-routes-express');
const swaggerUi = require('swagger-ui-express');
const yaml = require('js-yaml');
const hash = require('object-hash');
const fs = require('fs');
const { pickBy } = require('ramda');
const bb = require('bluebird');
const { Op } = require('sequelize');
const R = require('ramda');
const { v4: uuidv4 } = require('uuid');
const EventEmitter = require('eventemitter2');
const axios = require('axios');
const curlirize = require('axios-curlirize');
const { addJob } = require('./worker/queue');
const { configureAxiosSSL } = require('./lib/sslConfig');

const cacheSettings = {
  '*': [
    'getAffiliateAgents',
    'getAffiliateDesks',
    'getPickupPoints',
    // 'bookingsProductSearch',
    'getCreateBookingFields',
  ],
};
const ti2Events = new EventEmitter({ captureRejections: true, wildcard: true });
ti2Events.on('event error', console.error);
ti2Events.on('error', console.error);

const schema = yaml.load(fs.readFileSync(`${__dirname}/api.yml`));

const auth = require('./auth/authHandler');
const pingController = require('./controllers/ping');
const adminController = require('./controllers/admin');
const appController = require('./controllers/app');
const userController = require('./controllers/user');
const bookingsController = require('./controllers/bookings');
const allotmentController = require('./controllers/allotment');
const productFilesArchiveController = require('./controllers/productFilesArchive');
const creditorInvoiceController = require('./controllers/creditorInvoice');
const bookingToolsController = require('./controllers/bookingTools');
const { Integration } = require('./models');
const cache = require('./cache');
const getErrorMessage = require('./lib/get-error-message.js');
const summarizeRequestBody = require('./lib/request-body-summary');
const { SAFE_ERROR_CODES, stripUntrustedSessionFlagsDeep } = require('./lib/credential-request');

// src : https://github.com/ramda/ramda/issues/3137#issuecomment-1016012904
const rebuild = fn => obj =>
  Object.fromEntries(Object.entries(obj).flatMap(([k, v]) => fn(k, v)));

const isNumber = value => !Number.isNaN(Number(value));
const isCorruptedTokenError = err => R.pathOr(false, ['code'], err) === 'CORRUPTED_TOKEN';

const axiosSafeRequest = R.pick(['headers', 'method', 'url', 'data']);
const axiosSafeResponse = response => {
  const retVal = R.pick(['data', 'status', 'statusText', 'headers', 'request', 'config'], response);
  retVal.request = axiosSafeRequest(retVal.request);
  retVal.config = axiosSafeRequest(retVal.config);
  return retVal;
};

module.exports = async ({
  apiDocs = true,
  pluginCapabilities: pluginCapabilitiesParam = {},
  plugins: pluginsParam = {},
  pluginsInstantiated = false,
  port: portParam,
  startServer = true,
  worker = false,
}) => {
  const port = portParam || process.env.PORT || 10010;
  // create the plugin instances
  const plugins = pluginsInstantiated || await bb.map(Object.entries(pluginsParam), async ([pluginName, Plugin]) => {
    // pass all env variables
    const pluginEnv = pickBy(
      (_val, key) => key.substring(0, `ti2_${pluginName}`.length)
        .replace('-', '_') === `ti2_${pluginName}`,
      process.env,
    );
    const params = {};
    Object.entries(pluginEnv).forEach(([attr, value]) => {
      const nuName = attr.replace(/_/g, '-').replace(`ti2-${pluginName}-`, '');
      params[nuName] = value;
    });
    // Create a new axios instance for this plugin and configure SSL if needed
    const pluginAxios = axios.create();
    configureAxiosSSL(pluginAxios, process.env.SSL_INSECURE_ALLOWED_DOMAINS);

    const pluginInstance = await new Plugin({
      ...(pluginName === 'tourplannx' && {
        supplierOptionsAndRatesStore: require('./lib/tourplanNxSupplierOptionsAndRatesStore').getSupplierOptionsAndRatesStore(),
      }),
      cache: {
        drop: args => cache.drop({ ...args, pluginName }),
        get: args => cache.get({ ...args, pluginName }),
        getOrExec: args => cache.getOrExec({ ...args, pluginName }),
        save: args => cache.save({ ...args, pluginName }),
        saveVersioned: args => cache.saveVersioned({ ...args, pluginName }),
        saveProductSyncStatus: args => cache.saveProductSyncStatus({ ...args, pluginName }),
        saveIfNotExists: args => cache.saveIfNotExists({ ...args, pluginName }),
        expireIfValue: args => cache.expireIfValue({ ...args, pluginName }),
        dropIfValue: args => cache.dropIfValue({ ...args, pluginName }),
        scan: args => cache.scan({ ...args, pluginName }),
        size: args => cache.cache.strlen(`${pluginName}:${args.key}`),
      },
      axios: pluginAxios,
      events: ti2Events,
      name: pluginName,
      ...params,
      capabilities: R.pathOr({}, [pluginName], pluginCapabilitiesParam),
    });
    return pluginInstance;
  });
  plugins.forEach(plugin => {
    const configuredCapabilities = R.path([plugin.name], pluginCapabilitiesParam);
    Object.assign(plugin, {
      capabilities: configuredCapabilities === undefined
        ? plugin.capabilities || {}
        : configuredCapabilities,
    });
  });
  if (worker) {
    return require('./worker/index')({ plugins });
  }
  // make sure all plugins have a DB entry
  const pluginNames = plugins.map(R.prop('name'));
  const matchedIntegrations = await Integration.findAll({
    attributes: ['name'],
    where: {
      name: {
        [Op.in]: pluginNames,
      },
    },
    raw: true,
  });
  const matchedIntegrationsNames = matchedIntegrations.map(R.prop('name'));
  const missingIntegrations = R.difference(pluginNames, matchedIntegrationsNames);
  if (missingIntegrations.length > 0) {
    // need to crete the missing integrations
    await Integration.bulkCreate(missingIntegrations.map(name => ({
      name,
      packageName: `ti2-${name}`,
      adminEmail: `ti2+${name}@localhost.local`,
    })));
  }
  // create the API Web server
  const app = express();
  // Usage maps for large integrations can exceed the parser's 1 MB default.
  app.post('/:app/:userId/:hint/product-files-archive',
    auth['admin,user'], express.json({ limit: '64mb' }));
  const api = {
    ...pingController,
    ...adminController,
    ...appController(plugins),
    ...userController(plugins),
    ...bookingsController(plugins),
    ...allotmentController(plugins),
    ...productFilesArchiveController(plugins),
    ...creditorInvoiceController(plugins),
    ...bookingToolsController(plugins),
    cache: R.omit(['cache'], cache),
  }; // mehthods that should map to the yaml api spec
  app.plugins = plugins;
  // add the plugin schema to the schema
  const appControllers = {};
  const allSchema = plugins.filter(e => e.schema).reduce((prev, { schema: currSchema, name }) => {
    appControllers[name] = R.uniq(R.pluck(['operationId'])(R.flatten(Object.values(currSchema.paths || {}).map(Object.values))));
    const newSchema = R.modifyPath(
      ['paths'],
      rebuild(
        (attr, val) => {
          const newVal = {};
          Object.entries(val).forEach(([pathAttr, pathValue]) => {
            newVal[pathAttr] = R.modifyPath(['operationId'], operationName => `${name}_${operationName}`, pathValue);
          });
          return [[`/apps/${name}${attr}`, newVal]];
        },
      ),
      currSchema,
    );
    return R.mergeDeepLeft(prev, newSchema);
  }, schema);
  Object.entries(appControllers).forEach(([name, actions]) => {
    actions.forEach(action => {
      const thePlugin = plugins.find(({ name: pluginName }) => pluginName === name);
      api[`${name}_${action}`] = thePlugin[action]({ plugins, api });
    });
  });
  createMiddleware(allSchema, app, (_err, middleware) => {
    if (apiDocs) {
      app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(allSchema));
    }
    app.options('*', middleware.CORS(), (_req, res) => res.sendStatus(204));
    app.use(
      middleware.metadata(),
      middleware.CORS(),
      middleware.parseRequest(),
      // middleware.validateRequest(),
    );
    app.use(compression());
    const connect = connector(api, allSchema, {
      security: auth,
      notFound: (req, res) => res.sendStatus(404),
      notImplemented: (req, res) => res.sendStatus(501),
    });
    const eventHandlerPlugins = plugins.filter(currentPlugin => (api.getAllFuncs(currentPlugin).indexOf('eventHandler') > -1));
    eventHandlerPlugins.forEach(plugin => {
      plugin.eventHandler(ti2Events);
    });
    const composeBodyFromReq = req => {
      const requestId = uuidv4();
      return {
        requestId,
        date: Math.floor(Date.now() / 1e3),
        url: req.url,
        body: summarizeRequestBody(req),
        params: req.pathParams,
        query: req.query,
        appRecord: req.appRecord,
        method: req.method,
        operationId: R.path(['openapi', 'operation', 'operationId'], req),
        client: req.headers['x-forwarded-for'] || req.connection.remoteAddress,
      };
    };
    app.use(async (req, res, next) => {
      if (req.body && typeof req.body === 'object') {
        req.body = stripUntrustedSessionFlagsDeep(req.body);
      }
      if (req.query && typeof req.query === 'object') {
        req.query = stripUntrustedSessionFlagsDeep(req.query);
      }
      const startHrTime = process.hrtime();
      const body = composeBodyFromReq(req);
      req.requestBody = R.clone(body);
      ti2Events.emit('request.start', body);
      req.requestId = body.requestId;
      res.on('finish', async () => {
        const elapsedHrTime = process.hrtime(startHrTime);
        const responseTimeInMs = parseInt(
          elapsedHrTime[0] * 1e3 + elapsedHrTime[1] / 1e6,
          10,
        );
        ti2Events.emit('request.end', {
          ...req.requestBody,
          cacheKey: req.cacheKey,
          responseTimeInMs,
          responseStatusCode: res.statusCode,
        });
      });

      const axiosPlugin = axios.create({ headers: { requestId: req.requestId } });
      if (/^\/products\/tourplannx\/[^/]+\/[^/]+\/search$/.test(req.path)
          && req.body && req.body.forceRefresh === true && !req.body.backgroundJob) {
        const cancellation = new AbortController();
        axiosPlugin.defaults.signal = cancellation.signal;
        const requestTimeout = Number(process.env.TOURPLAN_REQUEST_TIMEOUT_MS);
        axiosPlugin.defaults.timeout = Number.isFinite(requestTimeout) && requestTimeout > 0
          ? requestTimeout : 120 * 1000;
        res.once('close', () => {
          if (!res.writableFinished) cancellation.abort();
        });
      }
      const pluginName = R.pathOr(
        R.pathOr('ti2', ['params', 'app'], body),
        ['params', 'appKey'],
        body,
      );
      const userId = R.pathOr(undefined, ['params', 'userId'], body);
      const plugin = plugins.find(({ name }) => name === pluginName);
      const errorPathsAxiosErrors = R.pathOr(() => [], ['errorPathsAxiosErrors'], plugin)();
      const errorPathsAxiosAny = R.pathOr(() => [], ['errorPathsAxiosAny'], plugin)();

      axiosPlugin.interceptors.request.use(request => {
        ti2Events.emit(`${pluginName}.axios.request`, { ...axiosSafeRequest(request), userId });
        request.headers.common.requestId = req.requestId;
        return request;
      });
      axiosPlugin.interceptors.response.use(response => {
        ti2Events.emit(`${pluginName}.axios.response`, { ...axiosSafeResponse(response), userId });
        const errMsg = getErrorMessage({ err: response, handlers: errorPathsAxiosAny, force: false });
        if (errMsg) {
          if (process.env.debug) console.error(`error in ${pluginName}`, errMsg);
          if (ti2Events.events) {
            ti2Events.events.emit(`${pluginName}.axios.error`, {
              userId,
              response: axiosSafeResponse(response),
              requestId: req.requestId,
              err: errMsg,
            });
          }
          throw new Error(errMsg);
        }
        return response;
      }, err => {
        const errMsg = getErrorMessage({ err, handlers: errorPathsAxiosErrors });
        if (process.env.debug) console.error(`error in ${pluginName}`, errMsg);
        if (ti2Events.events) {
          ti2Events.events.emit(`${pluginName}.axios.error`, {
            userId,
            requestId: req.requestId,
            err: errMsg,
            ...(err.request ? { request: axiosSafeRequest(err.request) } : {}),
            ...(err.response ? { response: axiosSafeResponse(err.response) } : {}),
          });
        }
        return Promise.reject(errMsg);
      });
      if (process.env.debug) {
        curlirize(axiosPlugin);
      }
      req.axios = axiosPlugin;
      next();
    });

    app.use(async (req, res, next) => {
      try {
        const currentPlugin = req.pathParams
          ? plugins.find(p => p.name === req.pathParams.appKey)
          : null;
        /*
          currentPlugin = {
            cacheSettings: {
              getAffiliateDesks: {
                ttl: 60 * 60 * 24, // one day
              },
              getPickupPoints: {
                ttl: 60 * 60 * 24, // one day
                // we will do middleware caching for getPickupPoints
                cacheInMiddleware: true,
              },
            },
          }
        */
       const synchronousOnly = summarizeRequestBody.isCreditorInvoice(req)
         || summarizeRequestBody.isBookingTool(req)
         || summarizeRequestBody.isAllotmentPost(req)
         || summarizeRequestBody.isAgentPost(req)
         || summarizeRequestBody.isSessionValidationPost(req)
         || summarizeRequestBody.hasCredentials(req);
       // check if the operation is supposed to be ran in the background
        const backgroundJob = !synchronousOnly && R.pathOr(
          false, ['backgroundJob'], req.body,
        );
       if (backgroundJob) {
        const job = await addJob({
          type: 'api',
          method: req.method,
          url: req.url,
          headers: req.headers,
          payload: {
            ...req.body,
            requestId: req.requestId,
          },
        });
        return res.json({ jobId: job });
       }
       // intercept res.json
        const callbackUrl = !synchronousOnly && R.pathOr(
          false, ['callbackUrl'], req.body);
        if (callbackUrl) {
          // send callback
          const originalJson = res.json;
          res.json = function (data) {
            const callbackBody = {
              callbackUrl,
              request: body,
              result: data,
            };
            addJob({
              type: 'callback',
              payload: callbackBody,
              removeOnComplete: true,
            }).then();
            return originalJson.call(this, data);
          };
        }
        const pluginCacheSettings = R.pathOr({}, ['cacheSettings'], currentPlugin);
        // Filter plugin cache settings to only include those with cacheInMiddleware: true
        const filteredPluginCacheSettings = R.pickBy(
          value => R.pathOr(false, ['cacheInMiddleware'], value),
          pluginCacheSettings,
        );
        const cachingOperations = [
          ...cacheSettings['*'],
          ...(currentPlugin ? R.keys(filteredPluginCacheSettings) : []),
        ];
        const body = req.requestBody;
        const isTourplanNxUserScopedCacheable = body.params
          && body.params.appKey === 'tourplannx'
          && (body.operationId === 'getCreateBookingFields' || body.operationId === 'getAffiliateAgents');
        if (!summarizeRequestBody.isAgentPost(req)
            && !summarizeRequestBody.isSessionValidationPost(req)
            && !summarizeRequestBody.hasCredentials(req)
            && !isTourplanNxUserScopedCacheable
            && cachingOperations.indexOf(body.operationId) > -1) {
          const cacheBody = R.omit(['requestId', 'date'], body);
          const cacheKey = hash(cacheBody);
          req.cacheKey = cacheKey;
          const foundCache = await cache.get({
            pluginName: body.params.appKey,
            key: cacheKey,
          });
          if (foundCache) {
            // console.log('foundCache', cacheKey);
            res.json(foundCache);
          }
          const realSend = res.json;
          res.json = newData => { // new res.json
            if (res.statusCode === 200 || res.statusCode === 304) {
              cache.save({
                pluginName: req.pathParams.appKey,
                key: cacheKey,
                value: newData,
                skipTTL: R.path([body.operationId, 'skipTTL'], filteredPluginCacheSettings),
                ttl: 60 * 60 * 24, // one day
              });
            }
            // console.log('newData', cacheKey);
            if (!res.headersSent) {
              // console.log('send new data', cacheKey);
              return realSend.apply(res, [newData]);
            }
          };
        }
        return next();
      } catch (err) {
        return next(err);
      }
    });
    connect(app);
    app.use(middleware.mock());
    // global error Handling
    app.use((err, req, res, next) => {
      if (isCorruptedTokenError(err) && !process.env.JEST_WORKER_ID) {
        console.warn('Invalid stored integration token', {
          requestId: req.requestId,
          integrationId: R.path(['context', 'integrationId'], err),
          userId: R.path(['context', 'userId'], err),
          hint: R.path(['context', 'hint'], err),
          errorCode: R.path(['cause', 'code'], err),
          errorName: R.path(['cause', 'name'], err),
          message: R.path(['cause', 'message'], err),
        });
      }
      if (process.env.CONSOLE_ERRORS || process.env.JEST_WORKER_ID) {
        console.error(R.pathOr(err, ['response', 'data'], err));
      }
      if (res.headersSent) {
        return next(err);
      }
      const safeCode = err && typeof err === 'object' && SAFE_ERROR_CODES.has(err.code)
        ? err.code : null;
      return res.status((() => {
        if (!isNumber(err.status)) return 500;
        return Number(err.status);
      })()).send({
        message: typeof err === 'string'
          ? err
          : (safeCode ? (err.message || 'Internal Error')
            : (R.path(['response', 'data', 'errorMessage'], err) || err.message || 'Internal Error')),
        ...(safeCode && { code: safeCode }),
        ...(safeCode && req.requestId && { requestId: req.requestId }),
      });
    });
  });

  if (startServer) {
    app.listen(port, () => console.log(`ti2 waiting on port ${port}`));
  }
  // first create a generic "terminator"
  const terminator = sig => {
    if (typeof sig === 'string') {
      console.log(
        '%s: Received %s - terminating ti2 ...',
        Date(Date.now()),
        sig,
      );
      process.exit(1);
    }
    console.log('%s: Node server stopped.', Date(Date.now()));
  };

  // then implement it for every process signal related to exit/quit
  [
    'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT',
    'SIGBUS', 'SIGFPE', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGTERM',
  ].forEach(element => {
    process.on(element, () => { terminator(element); });
  });

  return app;
};
