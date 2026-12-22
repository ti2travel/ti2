const R = require('ramda');
const { configureAxiosSSL } = require('./sslConfig');

const SAFE_ERROR_CODES = new Set([
  'externalSessionRequired',
  'externalSessionInvalid',
  'externalSessionSourceMismatch',
  'nxMaxUsersExceeded',
  'nxPermissionDenied',
  'nxUpstreamError',
]);

const createCredentialClient = (app, requestId) => configureAxiosSSL(
  app.axios.create({ headers: { requestId } }),
  process.env.SSL_INSECURE_ALLOWED_DOMAINS,
);

const stripUntrustedSessionFlags = payload => (
  payload && typeof payload === 'object' && !Array.isArray(payload)
    ? R.omit(['allowCachedSession', 'sessionSource'], payload)
    : payload
);

const isAuthorizedBackgroundSession = req => (
  R.path(['auth', 'subject'], req) === 'admin'
  && String((req && typeof req.header === 'function' ? req.header('x-ti2-session-source') : '') || '')
    .trim()
    .toLowerCase() === 'background'
);

const extractSafeUpstreamCode = (err, upstreamStatus) => {
  const existingCode = String(R.path(['code'], err) || '');
  if (SAFE_ERROR_CODES.has(existingCode)) return existingCode;
  const responseData = R.path(['response', 'data'], err);
  const text = typeof responseData === 'string'
    ? responseData
    : [
      R.path(['ErrorMessage'], responseData),
      R.path(['Error'], responseData),
      R.path(['Detail'], responseData),
      R.path(['Message'], responseData),
      R.path(['message'], responseData),
      R.path(['message'], err),
    ].filter(Boolean).join(' ');
  if (/maxusersexceeded|maximum number of users|max users exceeded/i.test(text)) {
    return 'nxMaxUsersExceeded';
  }
  if (/permission denied|access denied|not authorized|insufficient rights|does not have permission|no permission|security setting|not permitted/i.test(text)) {
    return 'nxPermissionDenied';
  }
  if (Number.isInteger(upstreamStatus) && upstreamStatus >= 500 && upstreamStatus <= 599) {
    return 'nxUpstreamError';
  }
  return null;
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

const redactCredentialError = (err, message) => {
  if (!err || typeof err !== 'object') return err;
  const upstreamStatus = Number(R.path(['response', 'status'], err) || R.path(['status'], err));
  const hasUpstreamStatus = Number.isInteger(upstreamStatus)
    && upstreamStatus >= 400
    && upstreamStatus <= 599;
  const resolvedStatus = hasUpstreamStatus
    ? upstreamStatus
    : (err.code === 'ECONNABORTED' ? 504 : 502);
  const code = extractSafeUpstreamCode(err, hasUpstreamStatus ? upstreamStatus : null);
  if (!err.isAxiosError) {
    if (code && !err.code) err.code = code;
    return err;
  }
  const error = new Error(safeMessageForCode(code, err.safeMessage || message));
  error.status = resolvedStatus;
  if (code) error.code = code;
  return error;
};

module.exports = {
  SAFE_ERROR_CODES,
  createCredentialClient,
  isAuthorizedBackgroundSession,
  redactCredentialError,
  stripUntrustedSessionFlags,
};
