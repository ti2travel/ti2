const R = require('ramda');

// Only a server caller with the admin key can mark a request as a background task.
const isBackgroundTask = req => R.path(['auth', 'subject'], req) === 'admin'
  && R.path(['headers', 'x-ti2-session-source'], req) === 'background';

module.exports = { isBackgroundTask };
