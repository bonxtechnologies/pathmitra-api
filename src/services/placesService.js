/**
 * Places autocomplete + reverse geocode + place details.
 * Uses Google Places (New) + Geocoding when GOOGLE_MAPS_API_KEY is set (cached in Redis).
 * Otherwise returns curated India demo places (Bilaspur / Raipur first, then other cities).
 */

const crypto = require('crypto');
const config = require('../config');
const redis = require('../config/redis');
const breaker = require('../lib/breaker');

const DEMO_PLACES = [
  // Bilaspur (Chhattisgarh)
  { id: 'bsp1', name: 'Bilaspur New Bus Stand', address: 'New Bus Stand, Bilaspur, Chhattisgarh', lat: 22.0797, lng: 82.1409, city: 'Bilaspur' },
  { id: 'bsp2', name: 'Bilaspur Railway Station', address: 'Bilaspur Junction, Bilaspur', lat: 22.0626, lng: 82.1617, city: 'Bilaspur' },
  { id: 'bsp3', name: 'Gol Bazar', address: 'Gol Bazar, Bilaspur', lat: 22.0782, lng: 82.1495, city: 'Bilaspur' },
  { id: 'bsp4', name: 'Vyapar Vihar', address: 'Vyapar Vihar, Bilaspur', lat: 22.0905, lng: 82.1482, city: 'Bilaspur' },
  { id: 'bsp5', name: 'Rama Magneto Mall', address: 'Rama Magneto The Mall, Bilaspur', lat: 22.0734, lng: 82.1568, city: 'Bilaspur' },
  { id: 'bsp6', name: 'Torwa Chowk', address: 'Torwa Chowk, Bilaspur', lat: 22.0558, lng: 82.1752, city: 'Bilaspur' },
  { id: 'bsp7', name: 'CMD College', address: 'CMD College Road, Bilaspur', lat: 22.0861, lng: 82.1394, city: 'Bilaspur' },
  { id: 'bsp8', name: 'Nehru Chowk', address: 'Nehru Chowk, Bilaspur', lat: 22.0815, lng: 82.1458, city: 'Bilaspur' },
  // Raipur (Chhattisgarh)
  { id: 'rpr1', name: 'Raipur Pandri Bus Stand', address: 'Pandri Bus Stand, Raipur', lat: 21.2465, lng: 81.661, city: 'Raipur' },
  { id: 'rpr2', name: 'Raipur Railway Station', address: 'Raipur Junction, Raipur', lat: 21.258, lng: 81.629, city: 'Raipur' },
  { id: 'rpr3', name: 'Telibandha', address: 'Telibandha / Marine Drive, Raipur', lat: 21.2418, lng: 81.6542, city: 'Raipur' },
  { id: 'rpr4', name: 'GE Road', address: 'GE Road, Raipur', lat: 21.2355, lng: 81.6488, city: 'Raipur' },
  { id: 'rpr5', name: 'Magneto The Mall', address: 'Magneto The Mall, Raipur', lat: 21.2324, lng: 81.6631, city: 'Raipur' },
  { id: 'rpr6', name: 'VIP Road', address: 'VIP Road, Raipur', lat: 21.2512, lng: 81.6415, city: 'Raipur' },
  { id: 'rpr7', name: 'Shankar Nagar', address: 'Shankar Nagar, Raipur', lat: 21.2446, lng: 81.6298, city: 'Raipur' },
  { id: 'rpr8', name: 'Ambedkar Hospital', address: 'Dr. Bhimrao Ambedkar Hospital, Raipur', lat: 21.2498, lng: 81.6352, city: 'Raipur' },
  // Corridor stops
  { id: 'cor1', name: 'Bhatapara Bus Stand', address: 'Bus Stand, Bhatapara', lat: 21.7357, lng: 81.9466, city: 'Bhatapara' },
  { id: 'cor2', name: 'Simga Chowk', address: 'Simga Chowk, Simga', lat: 21.629, lng: 81.697, city: 'Simga' },
  // Other cities (kept for search)
  { id: 'p1', name: 'Connaught Place', address: 'Connaught Place, New Delhi', lat: 28.6315, lng: 77.2167, city: 'Delhi' },
  { id: 'p2', name: 'India Gate', address: 'India Gate, New Delhi', lat: 28.6129, lng: 77.2295, city: 'Delhi' },
  { id: 'p5', name: 'IGI Terminal 3', address: 'Indira Gandhi Intl Airport T3, New Delhi', lat: 28.5562, lng: 77.1, city: 'Delhi' },
  { id: 'p15', name: 'Jaipur Railway', address: 'Jaipur Junction Railway Station', lat: 26.9196, lng: 75.7873, city: 'Jaipur' },
  { id: 'p16', name: 'Agra Cantt', address: 'Agra Cantt Railway Station', lat: 27.1579, lng: 78.01, city: 'Agra' },
];

const AC_FIELD_MASK =
  'suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.distanceMeters';
const DETAILS_FIELD_MASK =
  'id,displayName,formattedAddress,location,addressComponents,shortFormattedAddress';

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizePlaceId(placeId) {
  if (!placeId) return null;
  const raw = String(placeId).trim();
  return raw.startsWith('places/') ? raw.slice('places/'.length) : raw;
}

function cityFromComponents(components) {
  if (!Array.isArray(components) || !components.length) return null;
  const has = (types) => components.find((c) => types.every((t) => (c.types || []).includes(t)));
  const locality =
    has(['locality']) ||
    has(['administrative_area_level_3']) ||
    has(['administrative_area_level_2']) ||
    has(['sublocality', 'sublocality_level_1']);
  return locality?.longText || locality?.long_name || locality?.shortText || locality?.short_name || null;
}

function cityFromFormattedAddress(address) {
  if (!address) return null;
  const parts = String(address)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // "Street, Locality, City, State 492001, India" — prefer penultimate before state/pin
  if (parts.length >= 3) return parts[parts.length - 3] || parts[1];
  return parts[1] || parts[0] || null;
}

/** Google Plus Codes look like 4425+696 — never show these as the place title */
const PLUS_CODE_RE = /^[A-Z0-9]{2,8}\+[A-Z0-9]{2,7}\b/i;

function isPlusCodeText(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  if (PLUS_CODE_RE.test(s)) return true;
  // Whole token is only a plus code (no street text)
  return /^[A-Z0-9]{2,8}\+[A-Z0-9]{2,7}$/i.test(s);
}

function stripPlusCode(address) {
  const raw = String(address || '').trim();
  if (!raw) return '';
  const cleaned = raw.replace(PLUS_CODE_RE, '').replace(/^[\s,]+/, '').trim();
  return cleaned || raw;
}

function componentName(components, types) {
  if (!Array.isArray(components)) return null;
  const hit = components.find((c) => types.some((t) => (c.types || []).includes(t)));
  const label = hit?.long_name || hit?.longText || hit?.short_name || hit?.shortText || null;
  return label && !isPlusCodeText(label) ? label : null;
}

function readablePlaceName(components, formattedAddress) {
  const premise = componentName(components, [
    'premise',
    'point_of_interest',
    'establishment',
    'subpremise',
  ]);
  const street = componentName(components, ['route', 'street_address']);
  const neighborhood = componentName(components, [
    'neighborhood',
    'sublocality',
    'sublocality_level_1',
    'sublocality_level_2',
  ]);
  const locality = componentName(components, ['locality', 'administrative_area_level_3']);

  // Prefer street/colony detail — never stop at city alone when more is available
  const head = premise || street;
  if (head && neighborhood && neighborhood.toLowerCase() !== head.toLowerCase()) {
    return `${head}, ${neighborhood}`;
  }
  if (head) return head;
  if (neighborhood) return neighborhood;
  if (locality) return locality;
  return stripPlusCode(formattedAddress).split(',')[0]?.trim() || 'Pinned location';
}

function pickGeocodeResult(results) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length) return null;
  const rank = (r) => {
    const types = r.types || [];
    if (types.includes('plus_code')) return 100;
    if (types.includes('street_address') || types.includes('premise')) return 1;
    if (types.includes('route') || types.includes('intersection')) return 2;
    if (types.includes('neighborhood') || types.includes('sublocality') || types.includes('sublocality_level_1')) return 3;
    if (types.includes('locality')) return 4;
    if (isPlusCodeText(r.formatted_address)) return 90;
    return 5;
  };
  return [...list].sort((a, b) => rank(a) - rank(b))[0];
}

function searchDemo(query, { lat, lng, limit = 8 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  let list = DEMO_PLACES;
  if (q.length >= 1) {
    list = DEMO_PLACES.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.address.toLowerCase().includes(q) ||
        p.city.toLowerCase().includes(q)
    );
  }
  if (lat != null && lng != null) {
    list = list
      .map((p) => ({ ...p, distanceKm: Number(haversineKm(lat, lng, p.lat, p.lng).toFixed(2)) }))
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }
  return list.slice(0, limit).map((p) => ({
    id: p.id,
    placeId: p.id,
    name: p.name,
    address: p.address,
    lat: p.lat,
    lng: p.lng,
    city: p.city,
    distanceKm: p.distanceKm,
    source: 'demo',
  }));
}

function reverseDemo(lat, lng) {
  let best = DEMO_PLACES[0];
  let bestD = Infinity;
  for (const p of DEMO_PLACES) {
    const d = haversineKm(lat, lng, p.lat, p.lng);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  if (bestD < 1.2) {
    return {
      name: best.name,
      address: best.address,
      lat,
      lng,
      city: best.city,
      placeId: best.id,
      source: 'demo',
    };
  }
  const city = best.city || null;
  const nearLabel = city ? `Near ${city}` : `Near ${best.name}`;
  return {
    name: nearLabel,
    address: city ? `${best.name}, ${city}` : best.address || nearLabel,
    lat: Number(lat),
    lng: Number(lng),
    city,
    placeId: null,
    source: 'approx',
  };
}

async function readGoogleError(res) {
  try {
    const text = await res.text();
    return text.slice(0, 240);
  } catch {
    return `HTTP ${res.status}`;
  }
}

async function googleAutocomplete(query, { lat, lng, sessionToken, limit = 8 } = {}) {
  const key = config.googleMapsApiKey;
  if (!key) return null;

  const cacheKey = `places:ac:v2:${query.toLowerCase()}:${lat?.toFixed?.(3) || ''}:${lng?.toFixed?.(3) || ''}`;
  // Session-billed requests skip shared cache so Details can close the session
  if (!sessionToken) {
    const cached = await redis.getJson(cacheKey);
    if (cached) return cached;
  }

  const body = {
    input: query,
    languageCode: 'en',
    regionCode: 'IN',
    includedRegionCodes: ['in'],
  };
  if (sessionToken) body.sessionToken = sessionToken;
  if (lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
    body.origin = { latitude: lat, longitude: lng };
    body.locationBias = {
      circle: { center: { latitude: lat, longitude: lng }, radius: 35000 },
    };
  }

  const res = await breaker.fetch(
    'google',
    'https://places.googleapis.com/v1/places:autocomplete',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': AC_FIELD_MASK,
      },
      body: JSON.stringify(body),
    },
    3500
  );
  if (!res.ok) {
    console.warn('[places] autocomplete', res.status, await readGoogleError(res));
    return null;
  }
  const data = await res.json();
  const suggestions = (data.suggestions || [])
    .map((s) => {
      const p = s.placePrediction;
      if (!p?.placeId) return null;
      const placeId = normalizePlaceId(p.placeId);
      const name = p.structuredFormat?.mainText?.text || p.text?.text;
      const address = p.text?.text || p.structuredFormat?.secondaryText?.text || name;
      const meters = Number(p.distanceMeters);
      return {
        id: placeId,
        placeId,
        name,
        address,
        city: cityFromFormattedAddress(address),
        distanceKm: Number.isFinite(meters) ? Number((meters / 1000).toFixed(2)) : undefined,
        source: 'google',
      };
    })
    .filter(Boolean)
    .slice(0, limit);

  if (!sessionToken && suggestions.length) {
    await redis.setJson(cacheKey, suggestions, 600);
  }
  return suggestions;
}

async function googlePlaceDetails(placeId, { sessionToken } = {}) {
  const key = config.googleMapsApiKey;
  const id = normalizePlaceId(placeId);
  if (!key || !id) return null;

  const cacheKey = `places:det:v2:${id}`;
  if (!sessionToken) {
    const cached = await redis.getJson(cacheKey);
    if (cached) return cached;
  }

  const qs = sessionToken ? `?sessionToken=${encodeURIComponent(sessionToken)}` : '';
  const res = await breaker.fetch(
    'google',
    `https://places.googleapis.com/v1/places/${encodeURIComponent(id)}${qs}`,
    {
      headers: {
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': DETAILS_FIELD_MASK,
      },
    },
    3500
  );
  if (!res.ok) {
    console.warn('[places] details', res.status, await readGoogleError(res));
    return null;
  }
  const data = await res.json();
  const address = data.formattedAddress || data.shortFormattedAddress;
  const place = {
    id: normalizePlaceId(data.id) || id,
    placeId: id,
    name: data.displayName?.text || address,
    address,
    lat: data.location?.latitude,
    lng: data.location?.longitude,
    city: cityFromComponents(data.addressComponents) || cityFromFormattedAddress(address),
    source: 'google',
  };
  if (place.lat != null) {
    await redis.setJson(cacheKey, place, 86400);
  }
  return place;
}

async function googleReverse(lat, lng) {
  const key = config.googleMapsApiKey;
  if (!key) return null;
  // v4: street + neighborhood names (not city-only)
  const cacheKey = `places:rev:v4:${Number(lat).toFixed(4)}:${Number(lng).toFixed(4)}`;
  const cached = await redis.getJson(cacheKey);
  if (cached) return cached;

  const url =
    `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}` +
    `&language=en&region=in&key=${key}`;
  const res = await breaker.fetch('google', url, {}, 3500);
  if (!res.ok) {
    console.warn('[places] reverse', res.status, await readGoogleError(res));
    return null;
  }
  const data = await res.json();
  if (data.status && data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
    console.warn('[places] reverse status', data.status, data.error_message || '');
  }
  // Google often returns a Plus Code first (e.g. "4425+696") — pick a street/locality instead
  const picked = pickGeocodeResult(data.results);
  if (!picked) return null;

  const formatted = stripPlusCode(picked.formatted_address || '');
  const city =
    cityFromComponents(picked.address_components) || cityFromFormattedAddress(formatted);
  const place = {
    name: readablePlaceName(picked.address_components, formatted),
    address: formatted || picked.formatted_address,
    lat: Number(lat),
    lng: Number(lng),
    city,
    placeId: picked.place_id || null,
    source: 'google',
  };
  await redis.setJson(cacheKey, place, 86400);
  return place;
}

async function googleNearby(opts = {}) {
  const key = config.googleMapsApiKey;
  const lat = Number(opts.lat);
  const lng = Number(opts.lng);
  const limit = Number(opts.limit) || 8;
  if (!key || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const cacheKey = `places:near:v1:${lat.toFixed(3)}:${lng.toFixed(3)}:${limit}`;
  const cached = await redis.getJson(cacheKey);
  if (cached) return cached;

  const res = await breaker.fetch(
    'google',
    'https://places.googleapis.com/v1/places:searchNearby',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask':
          'places.id,places.displayName,places.formattedAddress,places.location,places.shortFormattedAddress',
      },
      body: JSON.stringify({
        maxResultCount: Math.min(20, Math.max(1, limit)),
        rankPreference: 'DISTANCE',
        locationRestriction: {
          circle: { center: { latitude: lat, longitude: lng }, radius: 2500 },
        },
      }),
    },
    4000
  );
  if (!res.ok) {
    console.warn('[places] nearby', res.status, await readGoogleError(res));
    return null;
  }
  const data = await res.json();
  const rows = (data.places || [])
    .map((p) => {
      const placeId = normalizePlaceId(p.id);
      const address = p.formattedAddress || p.shortFormattedAddress || p.displayName?.text;
      const plat = p.location?.latitude;
      const plng = p.location?.longitude;
      if (!placeId || plat == null || plng == null) return null;
      return {
        id: placeId,
        placeId,
        name: p.displayName?.text || address,
        address,
        lat: plat,
        lng: plng,
        city: cityFromFormattedAddress(address),
        distanceKm: Number(haversineKm(lat, lng, plat, plng).toFixed(2)),
        source: 'google',
      };
    })
    .filter(Boolean)
    .slice(0, limit);

  if (rows.length) await redis.setJson(cacheKey, rows, 600);
  return rows;
}

async function autocomplete(query, opts = {}) {
  const q = String(query || '').trim();
  const limit = Number(opts.limit) || 8;
  // Empty query: real nearby map places when Maps is configured — never dump demo cities
  if (q.length < 1) {
    if (config.googleMapsApiKey) {
      try {
        const nearby = await googleNearby({ ...opts, limit });
        if (nearby?.length) return nearby;
      } catch (e) {
        console.warn('[places] nearby failed', e.message);
      }
      return [];
    }
    return searchDemo('', { ...opts, limit });
  }
  try {
    const google = await googleAutocomplete(q, { ...opts, limit });
    if (google?.length) return google;
  } catch (e) {
    console.warn('[places] google autocomplete failed', e.message);
  }
  // Only fall back to curated demo when Maps is not configured
  if (!config.googleMapsApiKey) return searchDemo(q, { ...opts, limit });
  return [];
}

async function details(placeId, opts = {}) {
  if (!placeId) return null;
  const id = normalizePlaceId(placeId);
  const demo = DEMO_PLACES.find((p) => p.id === id);
  if (demo) {
    return {
      id: demo.id,
      placeId: demo.id,
      name: demo.name,
      address: demo.address,
      lat: demo.lat,
      lng: demo.lng,
      city: demo.city,
      source: 'demo',
    };
  }
  try {
    const google = await googlePlaceDetails(id, opts);
    if (google?.lat != null) return google;
  } catch (e) {
    console.warn('[places] details failed', e.message);
  }
  return null;
}

async function reverseGeocode(lat, lng) {
  try {
    const google = await googleReverse(lat, lng);
    if (google) return google;
  } catch (e) {
    console.warn('[places] reverse failed', e.message);
  }
  return reverseDemo(lat, lng);
}

/** Opaque UUID for Places session billing (Autocomplete → Details). */
function newSessionToken() {
  return crypto.randomUUID();
}

function mapsConfigured() {
  return Boolean(config.googleMapsApiKey);
}

module.exports = {
  DEMO_PLACES,
  autocomplete,
  details,
  reverseGeocode,
  searchDemo,
  newSessionToken,
  mapsConfigured,
  normalizePlaceId,
};
