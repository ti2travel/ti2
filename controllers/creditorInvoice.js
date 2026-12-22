const { UserAppKey } = require('../models');
const { redactCredentialError, stripUntrustedSessionFlags } = require('../lib/credential-request');

const tourplanRequestTimeout = () => {
  const configured = Number(process.env.TOURPLAN_REQUEST_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 120 * 1000;
};

// The shared plugin client has no timeout. Bound this invoice call without changing its defaults.
const invoiceAxios = pluginAxios => config => pluginAxios({
  timeout: tourplanRequestTimeout(),
  ...config,
});

const pluginPayload = body => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const payload = { ...stripUntrustedSessionFlags(body) };
  delete payload.backgroundJob;
  delete payload.callbackUrl;
  return payload;
};

// Axios errors keep the posted body on `config`. Replace them before they reach the logger.
const clientError = error => {
  if (!error || typeof error !== 'object') return error;
  const redacted = redactCredentialError(error, 'Tourplan NX invoice request failed', { provider: 'tourplannx' });
  if (!error.isAxiosError) return redacted;
  const upstreamStatus = Number(error.response && error.response.status);
  const upstreamMessage = error.response && error.response.data
    && error.response.data.errorMessage;
  if (typeof upstreamMessage === 'string'
    && upstreamMessage
    && Number.isInteger(upstreamStatus)
    && upstreamStatus >= 400
    && upstreamStatus < 500
    && !redacted.code) {
    redacted.message = upstreamMessage;
  }
  return redacted;
};

const invoiceOperation = (plugins, method, unavailableMessage) => async (req, res, next) => {
  try {
    const { userId, hint } = req.params;
    const plugin = plugins.find(item => item.name === 'tourplannx');
    if (!plugin || typeof plugin[method] !== 'function') {
      return res.status(501).json({ message: unavailableMessage });
    }
    const integration = await UserAppKey.findOne({
      where: { userId, integrationId: 'tourplannx', hint },
    });
    if (!integration) return res.status(404).json({ message: 'Tourplan NX integration not found' });

    const result = await plugin[method]({
      axios: invoiceAxios(plugin.axios),
      token: await integration.token,
      userId,
      hint,
      payload: pluginPayload(req.body),
    });
    return res.json(result);
  } catch (error) {
    return next(clientError(error));
  }
};

module.exports = plugins => ({
  previewCreditorInvoice: invoiceOperation(
    plugins,
    'previewCreditorInvoice',
    'Tourplan NX invoice preview is unavailable',
  ),
  createCreditorInvoice: invoiceOperation(
    plugins,
    'createCreditorInvoice',
    'Tourplan NX invoice posting is unavailable',
  ),
  checkCreditorInvoice: invoiceOperation(
    plugins,
    'checkCreditorInvoice',
    'Tourplan NX invoice status is unavailable',
  ),
});
