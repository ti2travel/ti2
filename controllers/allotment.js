const assert = require('assert');

const { UserAppKey } = require('../models/index');
const { createCredentialClient, redactCredentialError, stripUntrustedSessionFlags } = require('../lib/credential-request');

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
    const results = await app.queryAllotment({
      axios: req.method === 'POST' || appKey === 'tourplannx'
        ? createCredentialClient(app, req.requestId) : axios,
      token,
      payload: req.method === 'POST'
        ? stripUntrustedSessionFlags(req.body)
        : stripUntrustedSessionFlags(query),
      userId,
      hint,
      requestId: req.requestId,
    });
    return res.json(results);
  } catch (err) {
    return next(req.method === 'POST' || appKey === 'tourplannx'
      ? redactCredentialError(err, 'Allotment request failed', { provider: appKey }) : err);
  }
};

module.exports = plugins => ({
  queryAllotment: queryAllotment(plugins),
});
