/**
 * After Redis restart, put APPROVED online partners from Postgres back into the geo store
 * so nearby pins work without each partner re-toggling online.
 */
const prisma = require('../config/db');
const locationStore = require('./locationStore');

async function restoreOnlinePartners() {
  const drivers = await prisma.driver.findMany({
    where: {
      isOnline: true,
      kycStatus: 'APPROVED',
      currentLat: { not: null },
      currentLng: { not: null },
      vehicles: { some: { isActive: true } },
    },
    include: {
      vehicles: { where: { isActive: true }, take: 1, include: { category: true } },
    },
    take: 500,
  });

  let n = 0;
  for (const d of drivers) {
    const v = d.vehicles[0];
    if (!v) continue;
    await locationStore.upsertPartnerLocation({
      driverId: d.id,
      userId: d.userId,
      lat: d.currentLat,
      lng: d.currentLng,
      categoryId: v.categoryId,
      categoryName: v.category?.name || v.categoryId,
      city: d.city || null,
    });
    n += 1;
  }
  if (n) console.log(`[locationStore] restored ${n} online partner(s) from DB`);
  return n;
}

module.exports = { restoreOnlinePartners };
