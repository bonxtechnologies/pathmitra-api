/** Partner ride-milestone incentives (daily / weekly / bonus). Admin → Settings → Incentives. */

const DEFAULT_TIERS = {
  daily: [
    { rides: 5, amount: 50 },
    { rides: 10, amount: 150 },
    { rides: 15, amount: 250 },
  ],
  weekly: [
    { rides: 25, amount: 400 },
    { rides: 40, amount: 800 },
    { rides: 60, amount: 1500 },
  ],
  bonus: [
    { rides: 80, amount: 1000 },
    { rides: 120, amount: 2000 },
  ],
};

function cleanTiers(raw, fallback) {
  const src = Array.isArray(raw) && raw.length ? raw : fallback;
  const out = [];
  for (const row of src.slice(0, 8)) {
    const rides = Math.round(Number(row?.rides) || 0);
    const amount = Math.round(Number(row?.amount) || 0);
    if (rides < 1 || amount < 1) continue;
    out.push({ rides, amount });
  }
  out.sort((a, b) => a.rides - b.rides);
  return out.length ? out : fallback.map((t) => ({ ...t }));
}

function normalizeIncentives(raw = {}) {
  const enabled = raw.enabled !== false;
  return {
    enabled,
    daily: {
      enabled: raw.daily?.enabled !== false,
      tiers: cleanTiers(raw.daily?.tiers, DEFAULT_TIERS.daily),
    },
    weekly: {
      enabled: raw.weekly?.enabled !== false,
      tiers: cleanTiers(raw.weekly?.tiers, DEFAULT_TIERS.weekly),
    },
    bonus: {
      enabled: raw.bonus?.enabled !== false,
      tiers: cleanTiers(raw.bonus?.tiers, DEFAULT_TIERS.bonus),
    },
  };
}

const incentiveDefaults = normalizeIncentives({});

module.exports = {
  DEFAULT_TIERS,
  normalizeIncentives,
  incentiveDefaults,
};
