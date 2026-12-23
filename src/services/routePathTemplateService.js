/**
 * Shared corridor path templates — stops + optional road geometry.
 * Partners publish when saving a fleet route; others can load and customize.
 */
const prisma = require('../config/db');
const { appError } = require('../lib/i18n');

const bad = (message, status = 400, code = null) => {
  if (code) return appError(code, status, null, message);
  return Object.assign(new Error(message), { status });
};

function normCity(v) {
  return String(v || '')
    .trim()
    .replace(/\s+/g, ' ');
}

function corridorKey(fromCity, toCity) {
  const a = normCity(fromCity).toLowerCase();
  const b = normCity(toCity).toLowerCase();
  if (!a || !b) return null;
  return `${a}|${b}`;
}

function sanitizeStops(stops) {
  const list = Array.isArray(stops) ? stops : [];
  return list
    .map((s, i) => {
      const name = String(s?.name || s?.label || '')
        .trim()
        .slice(0, 120);
      if (!name) return null;
      const lat = Number(s.lat);
      const lng = Number(s.lng);
      return {
        id: s.id || `s${i + 1}`,
        name,
        city: s.city ? String(s.city).trim().slice(0, 120) : '',
        address: s.address || s.landmark || '',
        landmark: s.landmark || s.address || '',
        lat: Number.isFinite(lat) ? lat : null,
        lng: Number.isFinite(lng) ? lng : null,
        pointId: s.pointId || null,
        time: s.time || null,
        platform: s.platform || null,
        boarding: s.boarding !== false,
        dropping: s.dropping !== false,
      };
    })
    .filter(Boolean)
    .slice(0, 40);
}

function present(row) {
  if (!row) return null;
  const raw = row.stops;
  const stops = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
  const operatingDays = Array.isArray(raw?.__days)
    ? raw.__days
    : Array.isArray(row.operatingDays)
      ? row.operatingDays
      : null;
  return {
    id: row.id,
    code: row.code || null,
    fromCity: row.fromCity,
    toCity: row.toCity,
    distanceKm: row.distanceKm,
    etaMin: row.etaMin,
    polyline: row.polyline || null,
    viaLabel: row.viaLabel || null,
    stops,
    operatingDays,
    usageCount: row.usageCount || 1,
    updatedAt: row.updatedAt,
  };
}

async function listTemplates({ q, from, to, limit = 40 } = {}) {
  const where = {};
  const fromCity = normCity(from);
  const toCity = normCity(to);
  if (fromCity && toCity) {
    where.key = corridorKey(fromCity, toCity);
  } else if (fromCity) {
    where.fromCity = { equals: fromCity, mode: 'insensitive' };
  } else if (toCity) {
    where.toCity = { equals: toCity, mode: 'insensitive' };
  }
  const term = String(q || '').trim();
  if (term) {
    where.OR = [
      { code: { contains: term, mode: 'insensitive' } },
      { fromCity: { contains: term, mode: 'insensitive' } },
      { toCity: { contains: term, mode: 'insensitive' } },
      { viaLabel: { contains: term, mode: 'insensitive' } },
    ];
  }

  const rows = await prisma.routePathTemplate.findMany({
    where,
    orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
    take: Math.min(Number(limit) || 40, 100),
  });
  return rows.map(present);
}

async function getByCorridor(fromCity, toCity) {
  const key = corridorKey(fromCity, toCity);
  if (!key) return null;
  const row = await prisma.routePathTemplate.findUnique({ where: { key } });
  return present(row);
}

async function getById(id) {
  if (!id) return null;
  const row = await prisma.routePathTemplate.findUnique({ where: { id: String(id) } });
  return present(row);
}

/**
 * Upsert shared path when a partner saves a fleet route.
 * Keeps the richer stop list if an older template had more stops.
 */
async function upsertTemplate(user, body = {}) {
  if (!user?.id) throw bad('Sign in required', 401);
  const fromCity = normCity(body.fromCity || body.from);
  const toCity = normCity(body.toCity || body.to);
  const key = corridorKey(fromCity, toCity);
  if (!key) throw bad('From and To cities are required');

  const stops = sanitizeStops(body.stops);
  if (stops.length < 2) throw bad('At least From and To stops are required');

  const code = body.code ? String(body.code).trim().slice(0, 24) : null;
  const distanceKm =
    body.distanceKm != null && Number.isFinite(Number(body.distanceKm))
      ? Number(body.distanceKm)
      : null;
  const etaMin =
    body.etaMin != null && Number.isFinite(Number(body.etaMin))
      ? Math.round(Number(body.etaMin))
      : null;
  const polyline = body.polyline ? String(body.polyline).slice(0, 200000) : null;
  const viaLabel = body.viaLabel ? String(body.viaLabel).trim().slice(0, 120) : null;
  const operatingDays = Array.isArray(body.operatingDays)
    ? [...new Set(body.operatingDays.map((d) => Number(d)).filter((d) => d >= 0 && d <= 6))].sort(
        (a, b) => a - b
      )
    : null;

  // Store operating days inside stops envelope metadata via a wrapper is messy —
  // keep on present() from JSON field by merging into stops payload meta.
  const stopsPayload = operatingDays ? { __days: operatingDays, items: stops } : stops;

  const existing = await prisma.routePathTemplate.findUnique({ where: { key } });
  if (existing) {
    const prevRaw = existing.stops;
    const prevStops = Array.isArray(prevRaw)
      ? prevRaw
      : Array.isArray(prevRaw?.items)
        ? prevRaw.items
        : [];
    const keepStops = stops.length >= prevStops.length ? stops : prevStops;
    const prevDays = Array.isArray(prevRaw?.__days) ? prevRaw.__days : null;
    const nextPayload =
      operatingDays || prevDays
        ? { __days: operatingDays || prevDays, items: keepStops }
        : keepStops;
    const updated = await prisma.routePathTemplate.update({
      where: { key },
      data: {
        code: code || existing.code,
        fromCity,
        toCity,
        distanceKm: distanceKm ?? existing.distanceKm,
        etaMin: etaMin ?? existing.etaMin,
        polyline: polyline || existing.polyline,
        viaLabel: viaLabel || existing.viaLabel,
        stops: nextPayload,
        usageCount: { increment: 1 },
      },
    });
    return present(updated);
  }

  const created = await prisma.routePathTemplate.create({
    data: {
      code,
      fromCity,
      toCity,
      key,
      distanceKm,
      etaMin,
      polyline,
      viaLabel,
      stops: stopsPayload,
      usageCount: 1,
    },
  });
  return present(created);
}

async function bumpUsage(id) {
  if (!id) return null;
  try {
    const updated = await prisma.routePathTemplate.update({
      where: { id: String(id) },
      data: { usageCount: { increment: 1 } },
    });
    return present(updated);
  } catch {
    return null;
  }
}

module.exports = {
  listTemplates,
  getByCorridor,
  getById,
  upsertTemplate,
  bumpUsage,
  corridorKey,
};
