const R = require('ramda');

const invoiceOperationIds = new Set(['createCreditorInvoice', 'checkCreditorInvoice', 'previewCreditorInvoice']);
const invoicePath = /^\/invoices\/tourplannx\/[^/]+\/[^/]+(?:\/(?:status|preview))?$/;
const allotmentPath = /^\/allotment\/[^/]+\/[^/]+(?:\/[^/]+)?\/?$/;
const agentPath = /^\/affiliate\/[^/]+\/[^/]+(?:\/[^/]+)?\/agents\/?$/;
const validationPath = /^\/[^/]+\/[^/]+\/validate\/?$/;
const nxBookingWritePath = /^\/bookings\/tourplannx\/[^/]+(?:\/[^/]+)?\/booking\/?$/;
const bookingToolPath = /^\/booking-tools\/[^/]+\/[^/]+\/[^/]+\/[^/]+\/?$/;

const operationId = req => (
  req.openapi && req.openapi.operation && req.openapi.operation.operationId
);

const invoiceLineCount = req => {
  const lines = req.body && req.body.invoice && req.body.invoice.lines;
  return { lineCount: Array.isArray(lines) ? lines.length : 0 };
};

const isCreditorInvoice = req => (
  invoiceOperationIds.has(operationId(req)) || invoicePath.test(req.path)
);

const isAllotmentPost = req => req.method === 'POST' && (
  operationId(req) === 'queryAllotment' || allotmentPath.test(req.path)
);

const isAgentPost = req => req.method === 'POST' && (
  operationId(req) === 'getAffiliateAgents' || agentPath.test(req.path)
);

const isSessionValidationPost = req => req.method === 'POST' && (
  operationId(req) === 'validateAppToken' || validationPath.test(req.path)
) && Boolean(req.body && (req.body.credentials || req.body.sessionRequired === true));

const isNxBookingWritePost = req => req.method === 'POST' && (
  nxBookingWritePath.test(req.path) || (operationId(req) === 'createBooking'
    && req.pathParams && req.pathParams.appKey === 'tourplannx')
);

// Booking-tool requests carry passenger details and the consultant's session.
const isBookingTool = req => operationId(req) === 'bookingTool' || bookingToolPath.test(req.path);

const bookingToolSummary = req => {
  const request = req.body && req.body.request;
  return {
    requestFields: request && typeof request === 'object' ? Object.keys(request) : [],
    hasCredentials: Boolean(req.body && req.body.credentials),
  };
};

const containsCredentials = value => {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsCredentials);
  if (Object.prototype.hasOwnProperty.call(value, 'credentials') && value.credentials) return true;
  return Object.keys(value).some(key => containsCredentials(value[key]));
};

const omitCredentialsDeep = value => {
  if (Array.isArray(value)) return value.map(omitCredentialsDeep);
  if (!value || typeof value !== 'object') return value;
  const cleaned = {};
  Object.keys(value).forEach(key => {
    if (key === 'credentials') return;
    cleaned[key] = omitCredentialsDeep(value[key]);
  });
  return cleaned;
};

const hasCredentials = req => Boolean(
  req && req.method !== 'GET' && req.body && typeof req.body === 'object' && containsCredentials(req.body),
);

const summarizeRequestBody = req => {
  if (isBookingTool(req)) return bookingToolSummary(req);
  if (isAllotmentPost(req) || isAgentPost(req) || isSessionValidationPost(req) || isNxBookingWritePost(req)) {
    return { hasCredentials: Boolean(req.body && req.body.credentials) };
  }
  if (operationId(req) === 'getProductFilesArchive') {
    return {
      selection: req.body && req.body.selection,
      usageHash: req.body && req.body.usageHash,
      usageCount: req.body && req.body.usage ? Object.keys(req.body.usage).length : 0,
    };
  }
  if (isCreditorInvoice(req)) return invoiceLineCount(req);
  if (hasCredentials(req)) {
    return {
      ...omitCredentialsDeep(req.body),
      hasCredentials: true,
    };
  }
  return req.body;
};

summarizeRequestBody.containsCredentials = containsCredentials;
summarizeRequestBody.hasCredentials = hasCredentials;
summarizeRequestBody.isCreditorInvoice = isCreditorInvoice;
summarizeRequestBody.isBookingTool = isBookingTool;
summarizeRequestBody.isAllotmentPost = isAllotmentPost;
summarizeRequestBody.isAgentPost = isAgentPost;
summarizeRequestBody.isSessionValidationPost = isSessionValidationPost;

module.exports = summarizeRequestBody;
