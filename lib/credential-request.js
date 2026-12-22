const R = require('ramda');
const { configureAxiosSSL } = require('./sslConfig');

const createCredentialClient = (app, requestId) => configureAxiosSSL(
  app.axios.create({ headers: { requestId } }),
  process.env.SSL_INSECURE_ALLOWED_DOMAINS,
);

// Keep the cancellation signal and timeout that the request middleware set on req.axios.
const createPluginCredentialClient = (app, requestId, reqAxios) => {
  const client = createCredentialClient(app, requestId);
  const defaults = reqAxios && reqAxios.defaults;
  if (defaults) {
    if (defaults.signal) client.defaults.signal = defaults.signal;
    if (defaults.timeout) client.defaults.timeout = defaults.timeout;
  }
  return client;
};

// A plugin sets requiresCredentialClient when its outbound requests carry user
// session credentials. Those requests must not go through req.axios, which
// emits request events with headers.
const usesCredentialClient = (app, payload) => Boolean(
  (payload && typeof payload === 'object' && payload.credentials)
  || (app && app.requiresCredentialClient === true),
);

// Facts about the caller that only Ti2 can verify. The subject comes from the
// bearer token. The source comes from the X-TI2-Session-Source header and is
// reported only for admin callers, so a user token cannot claim a background
// source. Plugins decide what, if anything, a caller context allows.
const callerContext = req => {
  const subject = R.path(['auth', 'subject'], req) || null;
  const header = req && typeof req.header === 'function'
    ? String(req.header('x-ti2-session-source') || '').trim().toLowerCase()
    : '';
  return {
    subject,
    source: subject === 'admin' && header === 'background' ? 'background' : 'interactive',
  };
};

// A plugin marks an error as safe to show by setting a string safeMessage.
// Ti2 then returns only safeMessage, code and status, never the original error.
const isSafePluginError = err => Boolean(
  err && typeof err === 'object' && typeof err.safeMessage === 'string' && err.safeMessage,
);

const errorStatus = (err, fallback) => {
  const status = Number(R.path(['response', 'status'], err) || R.path(['status'], err));
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : fallback;
};

const toSafePluginError = err => {
  const error = new Error(err.safeMessage);
  error.safeMessage = err.safeMessage;
  error.status = errorStatus(err, 500);
  if (typeof err.code === 'string' && err.code) error.code = err.code;
  return error;
};

const redactCredentialError = (err, message) => {
  if (isSafePluginError(err)) return toSafePluginError(err);
  if (!err || !err.isAxiosError) return err;
  const error = new Error(message);
  error.status = errorStatus(err, err.code === 'ECONNABORTED' ? 504 : 502);
  return error;
};

module.exports = {
  callerContext,
  createCredentialClient,
  createPluginCredentialClient,
  isSafePluginError,
  redactCredentialError,
  usesCredentialClient,
};
