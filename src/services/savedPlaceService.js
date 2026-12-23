const prisma = require('../config/db');

const MAX_SAVED = 10;
const TYPES = new Set(['HOME', 'WORK', 'PG', 'COLLEGE', 'GYM', 'OTHER']);
const SINGLE = new Set(['HOME', 'WORK']);

function bad(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function clean(body = {}) {
  const type = String(body.type || 'OTHER').toUpperCase();
  if (!TYPES.has(type)) throw bad('Invalid place type');
  const label = String(body.label || '').trim().slice(0, 60);
  if (!label) throw bad('Enter a label');
  const address = String(body.address || '').trim().slice(0, 240);
  if (!address) throw bad('Enter an address');
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('lat and lng are required');
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw bad('Invalid coordinates');
  const nameRaw = body.name != null ? String(body.name).trim().slice(0, 120) : '';
  return {
    type,
    label,
    name: nameRaw || null,
    icon: body.icon ? String(body.icon).slice(0, 40) : null,
    address,
    lat,
    lng,
    placeId: body.placeId ? String(body.placeId).slice(0, 120) : null,
    sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
  };
}

async function list(userId) {
  return prisma.savedPlace.findMany({
    where: { userId },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  });
}

async function create(userId, body) {
  const data = clean(body);
  const count = await prisma.savedPlace.count({ where: { userId } });
  if (count >= MAX_SAVED) throw bad(`You can save up to ${MAX_SAVED} places`);
  if (SINGLE.has(data.type)) {
    const existing = await prisma.savedPlace.findFirst({ where: { userId, type: data.type } });
    if (existing) {
      return prisma.savedPlace.update({ where: { id: existing.id }, data });
    }
  }
  return prisma.savedPlace.create({ data: { userId, ...data } });
}

async function update(userId, id, body) {
  const existing = await prisma.savedPlace.findFirst({ where: { id, userId } });
  if (!existing) throw bad('Place not found', 404);
  const data = clean({ ...existing, ...body });
  if (SINGLE.has(data.type) && data.type !== existing.type) {
    const clash = await prisma.savedPlace.findFirst({
      where: { userId, type: data.type, NOT: { id } },
    });
    if (clash) throw bad(`You already have a ${data.type.toLowerCase()} place`);
  }
  return prisma.savedPlace.update({ where: { id }, data });
}

async function remove(userId, id) {
  await prisma.savedPlace.deleteMany({ where: { id, userId } });
  return { removed: true };
}

async function replaceAll(userId, places) {
  const list = Array.isArray(places) ? places : [];
  if (list.length > MAX_SAVED) throw bad(`You can save up to ${MAX_SAVED} places`);
  const cleaned = list.map((p, i) => ({ userId, ...clean({ ...p, sortOrder: i }) }));
  await prisma.$transaction(async (tx) => {
    await tx.savedPlace.deleteMany({ where: { userId } });
    if (cleaned.length) await tx.savedPlace.createMany({ data: cleaned });
  });
  return list(userId);
}

module.exports = { list, create, update, remove, replaceAll, MAX_SAVED };
