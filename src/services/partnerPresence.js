/**
 * Geo-scoped partner presence over Socket.IO.
 * Passengers join H3 rooms; partners emit only on online / offline / cell change
 * (not every GPS tick) so map pins stay fresh without heavy polling.
 */

const { neighborhoodCells, toCell } = require('../lib/h3Cells');

const GEO_PREFIX = 'geo:';
const CITY_PREFIX = 'geo:city:';
/** Passenger subscribe ring — matches nearby search depth without flooding joins */
const SUBSCRIBE_RING_MAX = 2;
const SUBSCRIBE_RING_DEFAULT = 2;

let ioRef = null;

function bindIo(io) {
  ioRef = io || null;
}

function getIo() {
  return ioRef;
}

function geoRoom(cell) {
  return `${GEO_PREFIX}${cell}`;
}

function normCity(city) {
  return String(city || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** City-wide room for home “N partners online” chip (not GPS fan-out). */
function cityRoom(city) {
  const key = normCity(city);
  return key ? `${CITY_PREFIX}${key}` : null;
}

/** Same anonymized id shape as GET /api/rides/nearby */
function anonymizedPartnerId(driverId) {
  return `n-${String(driverId).slice(0, 8)}`;
}

function clampRing(ring) {
  const n = Number(ring);
  if (!Number.isFinite(n)) return SUBSCRIBE_RING_DEFAULT;
  return Math.max(0, Math.min(SUBSCRIBE_RING_MAX, Math.floor(n)));
}

/** Cells a passenger should join for nearby presence. */
function subscribeCells(lat, lng, ring = SUBSCRIBE_RING_DEFAULT) {
  return neighborhoodCells(Number(lat), Number(lng), clampRing(ring));
}

function emitToCells(io, cells, event, payload) {
  if (!io || !cells?.length) return;
  const seen = new Set();
  for (const cell of cells) {
    if (!cell || seen.has(cell)) continue;
    seen.add(cell);
    io.to(geoRoom(cell)).emit(event, payload);
  }
}

function presencePayload(op, record, extras = {}) {
  if (!record?.driverId) return null;
  return {
    op,
    id: anonymizedPartnerId(record.driverId),
    categoryId: record.categoryId || null,
    categoryName: record.categoryName || null,
    lat: record.lat != null ? Number(record.lat) : undefined,
    lng: record.lng != null ? Number(record.lng) : undefined,
    cell: record.cell || null,
    at: new Date().toISOString(),
    ...extras,
  };
}

/** Partner became visible (went online or entered a new cell). */
function broadcastUp(record, io = ioRef) {
  if (!io || !record?.cell) return;
  const payload = presencePayload('up', record);
  if (!payload) return;
  emitToCells(io, [record.cell], 'partners:presence', payload);
}

/** Partner left the map (offline / KYC revoke / account wipe). H3 pin rooms only. */
function broadcastDown(prev, io = ioRef) {
  if (!io || !prev?.driverId) return;
  const cells = [prev.cell].filter(Boolean);
  const payload = presencePayload('down', prev);
  if (!payload) return;
  // Strip coords on down — clients only need id + category
  delete payload.lat;
  delete payload.lng;
  emitToCells(io, cells.length ? cells : [], 'partners:presence', payload);
}

/**
 * City count chip — emit ONLY on true online/offline (not cell moves).
 * Tiny payload to geo:city:* rooms; passengers apply +/-1 with HTTP reconcile.
 */
function broadcastCityDelta(recordOrPrev, op, io = ioRef) {
  if (!io || !recordOrPrev?.driverId) return;
  const room = cityRoom(recordOrPrev.city);
  if (!room) return;
  const o = op === 'down' ? 'down' : 'up';
  io.to(room).emit('partners:city', {
    op: o,
    id: anonymizedPartnerId(recordOrPrev.driverId),
    city: recordOrPrev.city || null,
    at: new Date().toISOString(),
  });
}

/**
 * Cell change while still online: down in old cell, up in new cell.
 * Same-cell GPS updates must NOT call this.
 */
function broadcastMove(prev, next, io = ioRef) {
  if (!io || !next?.cell) return;
  if (prev?.cell && prev.cell !== next.cell) {
    broadcastDown({ ...prev, driverId: next.driverId || prev.driverId }, io);
  }
  broadcastUp(next, io);
}

/**
 * After upsert: emit only when partner is new to the hot store,
 * changed H3 cell, or changed category (bike → auto etc.).
 */
function broadcastAfterUpsert({ record, prev, cellChanged, categoryChanged, isNew }, io = ioRef) {
  if (!io || !record) return;
  if (isNew || !prev) {
    broadcastUp(record, io);
    return;
  }
  if (cellChanged) {
    broadcastMove(prev, record, io);
    return;
  }
  if (categoryChanged) {
    // Same cell, new vehicle type — refresh pin category for subscribers
    broadcastUp(record, io);
  }
}

function cellFor(lat, lng) {
  return toCell(lat, lng);
}

module.exports = {
  GEO_PREFIX,
  CITY_PREFIX,
  SUBSCRIBE_RING_MAX,
  SUBSCRIBE_RING_DEFAULT,
  bindIo,
  getIo,
  geoRoom,
  cityRoom,
  normCity,
  anonymizedPartnerId,
  subscribeCells,
  clampRing,
  broadcastUp,
  broadcastDown,
  broadcastCityDelta,
  broadcastMove,
  broadcastAfterUpsert,
  cellFor,
};
