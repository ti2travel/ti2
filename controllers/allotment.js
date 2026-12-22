const assert = require('assert');

const { UserAppKey } = require('../models/index');
const {
  callerContext,
  createCredentialClient,
  redactCredentialError,
  usesCredentialClient,
} = require('../lib/credential-request');

const queryAllotment = plugins => async (req, res, next) => {
  const {
    axios,
    params: {
      appKey,
      hint,
      userId,
    },
    query,
  } = req;
  let useCredentialClient = req.method === 'POST';
  try {
    const app = plugins.find(({ name }) => name === appKey);
    assert(app, `could not find the app ${appKey}`);
    const userAppKeys = await UserAppKey.findOne({
      where: {
        userId,
        integrationId: appKey,
        ...(hint && { hint }),
      },
    });
    assert(userAppKeys, 'could not find the app key');
    const token = await userAppKeys.token;
    assert(app.queryAllotment, 'could not find the allotment method');
    useCredentialClient = useCredentialClient || usesCredentialClient(app);
    const results = await app.queryAllotment({
      axios: useCredentialClient ? createCredentialClient(app, req.requestId) : axios,
      token,
      payload: req.method === 'POST' ? req.body : query,
      userId,
      hint,
      requestId: req.requestId,
      caller: callerContext(req),
    });
    return res.json(results);
  } catch (err) {
    return next(useCredentialClient
      ? redactCredentialError(err, 'Allotment request failed') : err);
  }
};

module.exports = plugins => ({
  queryAllotment: queryAllotment(plugins),
});
