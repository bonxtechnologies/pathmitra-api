/**
 * Self-check: batch matcher prefers global min ETA (bridge/fairness scenario).
 * Run: node scripts/test-dispatch.js
 */
const { matchMinCost } = require('../src/services/dispatchService');
const { neighborhoodCells } = require('../src/lib/h3Cells');
const { etaMinutesFromKm, haversineKm } = require('../src/lib/geo');

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
  console.log('OK:', msg);
}

// Scenario: P1 close to B; if A steals P1, B gets far partner
const edges = [
  { rideId: 'A', driverId: 'P1', cost: 15, etaMin: 15 }, // A←P1 5km-ish
  { rideId: 'A', driverId: 'P2', cost: 8, etaMin: 8 }, // A←P2 better for global
  { rideId: 'B', driverId: 'P1', cost: 6, etaMin: 6 }, // B←P1 best
  { rideId: 'B', driverId: 'P3', cost: 25, etaMin: 25 }, // B far leftover
];

const assigned = matchMinCost(edges);
const map = Object.fromEntries(assigned.map((a) => [a.rideId, a.driverId]));

assert(map.B === 'P1', 'B gets nearest partner P1');
assert(map.A === 'P2', 'A gets next-best P2 (not stealing P1)');
assert(assigned.length === 2, 'both rides assigned');

const cells = neighborhoodCells(28.6139, 77.209, 1);
assert(cells.length === 7, 'H3 k=1 returns 7 cells (Uber-style)');

const straight = haversineKm(28.61, 77.21, 28.62, 77.22);
const eta = etaMinutesFromKm(straight, 'CITY_RIDE', 1.35);
assert(eta >= 1, `road-factor ETA computed (${eta} min for ${straight.toFixed(2)} km straight)`);

console.log('\nAll dispatch/geo checks passed.');
