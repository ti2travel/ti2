const crypto = require('crypto');

const values = new Set(['QUOTE', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'INVOICED', 'OTHER']);

const isBookingStatusMap = map => map && typeof map === 'object' && !Array.isArray(map)
  && Object.entries(map).every(([code, status]) => code.trim() && values.has(status));

// Older TI2 versions allowed callers to save arbitrary settings JSON.
// Use the settings row's IDs because a lookup can match a different spelling.
const signatureFor = ({ userId, integrationId }, map) => crypto
  .createHmac('sha256', Buffer.from(process.env.dbCryptoKey, 'base64'))
  .update(JSON.stringify(['bookingStatusMap', userId, integrationId, map]))
  .digest();

const signBookingStatusMap = (scope, map) => ({ map, signature: signatureFor(scope, map).toString('hex') });

const readBookingStatusMap = (scope, value) => {
  if (!value || !isBookingStatusMap(value.map)
    || typeof value.signature !== 'string' || !/^[a-f0-9]{64}$/.test(value.signature)) return undefined;
  return crypto.timingSafeEqual(signatureFor(scope, value.map), Buffer.from(value.signature, 'hex'))
    ? value.map : undefined;
};

module.exports = { isBookingStatusMap, readBookingStatusMap, signBookingStatusMap };
