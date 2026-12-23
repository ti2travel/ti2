const R = require('ramda');
const { isBackgroundTask } = require('./background-task');

// Optional log of who called each endpoint. Set LOG_CALLERS=true to enable it.
// It never includes the request url, query, body or headers, because they can carry private data.
const logCaller = ({ req, res, responseTimeInMs }) => {
  if (process.env.LOG_CALLERS !== 'true') return;
  console.log(JSON.stringify({
    type: 'caller',
    requestId: req.requestId,
    method: req.method,
    operationId: R.path(['openapi', 'operation', 'operationId'], req),
    app: R.path(['pathParams', 'appKey'], req) || R.path(['pathParams', 'app'], req),
    caller: R.pathOr('none', ['auth', 'subject'], req),
    background: isBackgroundTask(req),
    status: res.statusCode,
    responseTimeInMs,
  }));
};

module.exports = { logCaller };
