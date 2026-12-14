const values = new Set(['QUOTE', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'INVOICED', 'OTHER']);

const isBookingStatusMap = map => map && typeof map === 'object' && !Array.isArray(map)
  && Object.entries(map).every(([code, status]) => code.trim() && values.has(status));

module.exports = { isBookingStatusMap };
