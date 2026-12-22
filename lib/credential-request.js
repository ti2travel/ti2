const R = require('ramda');
const { configureAxiosSSL } = require('./sslConfig');

const SAFE_ERROR_CODES = new Set([
  'externalSessionRequired',
  'externalSessionInvalid',
  'externalSessionSourceMismatch',
  'nxAgentRejected',
  'nxMaxUsersExceeded',
  'nxPermissionDenied',
  'nxUpstreamError',
]);

const EXTERNAL_SESSION_CODES = new Set([
  'externalSessionRequired',
  'externalSessionInvalid',
  'externalSessionSourceMismatch',
]);

const createCredentialClient = (app, requestId) => configureAxiosSSL(
  app.axios.create({ headers: { requestId } }),
  process.env.SSL_INSECURE_ALLOWED_DOMAINS,
);

const createPluginCredentialClient = (app, requestId, reqAxios) => {
  const client = createCredentialClient(app, requestId);
  const defaults = reqAxios && reqAxios.defaults;
  if (defaults) {
    if (defaults.signal) client.defaults.signal = defaults.signal;
    if (defaults.timeout) client.defaults.timeout = defaults.timeout;
  }
  return client;
};

const stripUntrustedSessionFlags = payload => (
  payload && typeof payload === 'object' && !Array.isArray(payload)
    ? R.omit(['allowCachedSession', 'sessionSource'], payload)
    : payload
);

const stripUntrustedSessionFlagsDeep = value => {
  if (Array.isArray(value)) return value.map(stripUntrustedSessionFlagsDeep);
  if (!value || typeof value !== 'object') return value;
  const cleaned = {};
  Object.keys(value).forEach(key => {
    if (key === 'allowCachedSession' || key === 'sessionSource') return;
    cleaned[key] = stripUntrustedSessionFlagsDeep(value[key]);
  });
  return cleaned;
};

const isAuthorizedBackgroundSession = req => (
  R.path(['auth', 'subject'], req) === 'admin'
  && String((req && typeof req.header === 'function' ? req.header('x-ti2-session-source') : '') || '')
    .trim()
    .toLowerCase() === 'background'
);

const extractSafeAgentRejectedMessage = text => {
  const match = String(text || '').match(/AgentCode\s*\(([^)]{1,64})\)\s+is\s+not\s+a\s+value\s+found/i);
  if (!match) return null;
  const safeCode = String(match[1] || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  return `AgentCode (${safeCode}) is not a value found in the FullAgent code table`;
};

const extractErrorText = err => {
  const responseData = R.path(['response', 'data'], err);
  return typeof responseData === 'string'
    ? responseData
    : [
      R.path(['ErrorMessage'], responseData),
      R.path(['Error'], responseData),
      R.path(['Detail'], responseData),
      R.path(['Message'], responseData),
      R.path(['message'], responseData),
      R.path(['message'], err),
    ].filter(Boolean).join(' ');
};

const extractSafeUpstreamClassification = (err, upstreamStatus, allowProviderClassification) => {
  const existingCode = String(R.path(['code'], err) || '');
  if (SAFE_ERROR_CODES.has(existingCode)) {
    return {
      code: existingCode,
      safeMessage: typeof err.safeMessage === 'string' && err.safeMessage ? err.safeMessage : null,
    };
  }
  if (!allowProviderClassification) return { code: null, safeMessage: null };
  const text = extractErrorText(err);
  const agentRejectedMessage = extractSafeAgentRejectedMessage(text);
  if (agentRejectedMessage) {
    return { code: 'nxAgentRejected', safeMessage: agentRejectedMessage };
  }
  if (/maxusersexceeded|maximum number of users|max users exceeded/i.test(text)) {
    return { code: 'nxMaxUsersExceeded', safeMessage: null };
  }
  if (/permission denied|access denied|not authorized|insufficient rights|does not have permission|no permission|security setting|not permitted/i.test(text)) {
    return { code: 'nxPermissionDenied', safeMessage: null };
  }
  if (Number.isInteger(upstreamStatus) && upstreamStatus >= 500 && upstreamStatus <= 599) {
    return { code: 'nxUpstreamError', safeMessage: null };
  }
  return { code: null, safeMessage: null };
};

const safeMessageForCode = (code, fallbackMessage) => {
  if (code === 'nxMaxUsersExceeded') {
    return 'The booking system rejected the request because the maximum number of concurrent users was reached.';
  }
  if (code === 'nxPermissionDenied') {
    return 'The booking system refused the request due to user permissions.';
  }
  return fallbackMessage;
};

const redactCredentialError = (err, message, options = {}) => {
  if (!err || typeof err !== 'object') return err;
  const allowProviderClassification = options.provider === 'tourplannx'
    || (options.provider === undefined && Boolean(err.isAxiosError));
  const upstreamStatus = Number(R.path(['response', 'status'], err) || R.path(['status'], err));
  const hasUpstreamStatus = Number.isInteger(upstreamStatus)
    && upstreamStatus >= 400
    && upstreamStatus <= 599;
  const resolvedStatus = hasUpstreamStatus
    ? upstreamStatus
    : (err.code === 'ECONNABORTED' ? 504 : 502);
  const { code, safeMessage } = extractSafeUpstreamClassification(
    err,
    hasUpstreamStatus ? upstreamStatus : null,
    allowProviderClassification,
  );
  if (!err.isAxiosError) {
    if (EXTERNAL_SESSION_CODES.has(code)) return err;
    if (code || (typeof err.safeMessage === 'string' && err.safeMessage)) {
      const safeError = new Error(safeMessage || safeMessageForCode(code, err.safeMessage || message));
      safeError.status = hasUpstreamStatus ? upstreamStatus : 500;
      if (code) safeError.code = code;
      return safeError;
    }
    return err;
  }
  const error = new Error(safeMessage || safeMessageForCode(code, err.safeMessage || message));
  error.status = resolvedStatus;
  if (code) error.code = code;
  return error;
};

module.exports = {
  SAFE_ERROR_CODES,
  createCredentialClient,
  createPluginCredentialClient,
  isAuthorizedBackgroundSession,
  redactCredentialError,
  stripUntrustedSessionFlags,
  stripUntrustedSessionFlagsDeep,
};
