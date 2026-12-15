const R = require('ramda');
const productSearchCacheKey = require('./productSearchCacheKey');
const { ttl: cacheTtl } = require('../cache');
const { createCredentialClient } = require('./credential-request');
const { isRemovalPending } = require('../services/integrationLifecycle');
const { addJob } = require('../worker/queue');

const organicRefreshRetrySeconds = 6 * 60 * 60;
const organicRefreshSessionRetrySeconds = 15 * 60;
const organicRefreshExpiryMarginSeconds = 7 * 24 * 60 * 60;
const oneDayProductSearchTtrSeconds = 24 * 60 * 60;
const defaultProductSearchTtrSeconds = 7 * oneDayProductSearchTtrSeconds;

const resolveProductSearchTtrSeconds = (token = {}, app = {}) => {
  const configured = token.ttlForProducts
    || R.path(['cacheSettings', 'bookingsProductSearch', 'ttr'], app);
  return configured == null ? defaultProductSearchTtrSeconds : configured;
};

const hasSessionCredentials = credentials => {
  const cookies = R.path(['cookies'], credentials);
  return Array.isArray(cookies) && cookies.length > 0;
};

const isSessionFailure = err => Boolean(err) && (
  ['externalSessionRequired', 'externalSessionInvalid'].includes(err.code)
  || [401, 428].includes(R.path(['response', 'status'], err) || err.status)
);

const setOrganicRefreshRetryWindow = ({ app, cacheKey, sessionFailure }) => app.cache.save({
  key: `${cacheKey}:organic-refresh`,
  value: { retryAfterFailureAt: Date.now() },
  ttl: sessionFailure ? organicRefreshSessionRetrySeconds : organicRefreshRetrySeconds,
});

// Both organic entry points share the admission and retry policy from ADR 0011.
const requestOrganicCatalogRefresh = async ({
  app, appKey, userId, hint, token, configuration, requestId, headers, credentials,
  sessionValidated = false,
}) => {
  if (appKey !== 'tourplannx' || !hasSessionCredentials(credentials)
    || R.prop('scheduledProductSyncEnabled', configuration) !== true
    || R.path(['capabilities', 'weeklyProductCatalogSync'], app) !== true) return;

  const cacheKey = productSearchCacheKey({ userId, hint });
  const logFailure = (step, err) => console.error(
    `[organic-refresh][requestId: ${requestId}] ${appKey} ${step} failed: ${R.propOr(err, 'message', err || {})}`,
  );
  try {
    const [secondsLeft, lastUpdated, lock, status, retry] = await Promise.all([
      cacheTtl({ pluginName: appKey, key: cacheKey }),
      app.cache.get({ key: `${cacheKey}:lastUpdated` }),
      app.cache.get({ key: `${cacheKey}:lock` }),
      app.cache.get({ key: `${cacheKey}:sync-status` }),
      app.cache.get({ key: `${cacheKey}:organic-refresh` }),
    ]);
    if (lock || retry || token.doNotCallPluginForProducts
      || R.path(['cacheSettings', 'bookingsProductSearch', 'doNotCall'], app)) return;
    const stale = lastUpdated
      && Date.now() - lastUpdated > resolveProductSearchTtrSeconds(token, app) * 1000;
    const partial = R.path(['lastSaved', 'partial'], status) === true;
    // TTL and sync metadata avoid downloading the full catalog on session heartbeats.
    if (secondsLeft !== -2 && !stale && !partial
      && (secondsLeft < 0 || secondsLeft > organicRefreshExpiryMarginSeconds)) return;
    // Removal is checked before the claim so deletion never consumes the retry window.
    if (await isRemovalPending({ userId, integrationId: appKey, hint })) return;
    // Claim before session checking so concurrent searches and validations share one attempt.
    const claimed = await app.cache.saveIfNotExists({
      key: `${cacheKey}:organic-refresh`,
      value: { requestedAt: Date.now() },
      ttl: organicRefreshRetrySeconds,
    });
    if (!claimed) return;
    if (!sessionValidated) {
      const sessionValid = await app.validateToken({
        axios: createCredentialClient(app, requestId),
        token,
        payload: { sessionRequired: true, credentials },
        userId,
        hint,
        requestId,
      });
      if (!sessionValid) {
        await setOrganicRefreshRetryWindow({ app, cacheKey, sessionFailure: true });
        return;
      }
    }
    await addJob({
      type: 'api',
      method: 'POST',
      url: `/products/${encodeURIComponent(appKey)}/${encodeURIComponent(userId)}/${encodeURIComponent(hint)}/search`,
      headers: { authorization: R.prop('authorization', headers) },
      payload: { forceRefresh: true, fullSyncTrigger: 'organic' },
    });
  } catch (err) {
    // Refresh admission is best effort; it must not fail the user's search or login.
    logFailure('refresh request', err);
    // Other failures retain the six-hour claim to bound repeated admission attempts.
    if (isSessionFailure(err)) {
      await setOrganicRefreshRetryWindow({ app, cacheKey, sessionFailure: true })
        .catch(retryErr => logFailure('retry window update', retryErr));
    }
  }
};

module.exports = {
  defaultProductSearchTtrSeconds,
  isSessionFailure,
  oneDayProductSearchTtrSeconds,
  requestOrganicCatalogRefresh,
  resolveProductSearchTtrSeconds,
  setOrganicRefreshRetryWindow,
};
