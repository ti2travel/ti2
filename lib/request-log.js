const R = require('ramda');

// Only the origin and path: the user information, query and fragment can carry credentials.
const safeUrl = ({ baseURL, url }) => {
  try {
    const { origin, pathname } = new URL(baseURL ? `${baseURL}/${url}` : url);
    return `${origin}${pathname.replace(/\/{2,}/g, '/')}`;
  } catch (err) {
    return undefined;
  }
};

// Debug log of the requests that a plugin sends to its external system.
// It never includes the query, headers or body, because they carry that system's credentials.
const logOutboundRequests = client => {
  client.interceptors.request.use(request => {
    console.log(JSON.stringify({
      type: 'outbound',
      requestId: R.path(['headers', 'requestId'], request),
      method: String(request.method).toUpperCase(),
      url: safeUrl(request),
    }));
    return request;
  });
};

module.exports = { logOutboundRequests };
