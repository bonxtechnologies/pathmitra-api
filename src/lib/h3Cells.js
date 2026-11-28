/**
 * H3 hexagonal cells — Uber-style neighborhood search.
 * Resolution ~9 ≈ city-block scale for India metros.
 */
const h3 = require('h3-js');

/** Default resolution for nearby partner search (~0.1–0.2 km edge). */
const DEFAULT_RES = 9;

/** k=1 → 7 cells (center + 6); k=2 → 19; k=3 → 37 */
const DEFAULT_RING_K = 1;

function toCell(lat, lng, res = DEFAULT_RES) {
  return h3.latLngToCell(Number(lat), Number(lng), res);
}

function cellCenter(cell) {
  const [lat, lng] = h3.cellToLatLng(cell);
  return { lat, lng };
}

/** Expand search: start k=1 (7 cells), grow if empty. */
function neighborhoodCells(lat, lng, k = DEFAULT_RING_K, res = DEFAULT_RES) {
  const origin = toCell(lat, lng, res);
  return h3.gridDisk(origin, k);
}

function expandRingPlan() {
  // Progressive rings until we find partners or hit cap
  return [1, 2, 3];
}

module.exports = {
  DEFAULT_RES,
  DEFAULT_RING_K,
  toCell,
  cellCenter,
  neighborhoodCells,
  expandRingPlan,
  h3,
};
