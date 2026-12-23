#!/usr/bin/env node
/**
 * Refresh Bilaspur test fleet + Bilaspur → Bhatapara → Baloda Bazar → Raipur corridor.
 * Safe to re-run. Uses .env / .env.dev DATABASE_URL.
 *
 * Usage: node scripts/seed-bilaspur-test-data.js
 */
require('../src/config/loadEnv');
const { PrismaClient } = require('@prisma/client');
const { seedBilaspurDemo } = require('../prisma/seedBilaspurDemo');

const prisma = new PrismaClient();

async function ensureUser({ phone, name, role, email, city }) {
  let user = await prisma.user.findUnique({
    where: { phone },
    include: { customer: true, driver: true, wallet: true, admin: true },
  });
  if (!user) {
    const data = {
      phone,
      name,
      role,
      email: email || undefined,
    };
    if (role === 'CUSTOMER') {
      data.customer = { create: { city: city || 'Bilaspur' } };
      data.wallet = { create: { balance: 0 } };
    } else if (role === 'DRIVER') {
      data.driver = { create: { city: city || 'Bilaspur', kycStatus: 'APPROVED' } };
      data.wallet = { create: { balance: 0 } };
    }
    user = await prisma.user.create({
      data,
      include: { customer: true, driver: true, wallet: true, admin: true },
    });
  } else if (role === 'DRIVER' && !user.driver) {
    await prisma.driver.create({ data: { userId: user.id, city: city || 'Bilaspur', kycStatus: 'APPROVED' } });
    user = await prisma.user.findUnique({
      where: { phone },
      include: { customer: true, driver: true, wallet: true, admin: true },
    });
  }
  return user;
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL missing');
    process.exit(1);
  }
  const cats = await prisma.vehicleCategory.findMany();
  const catsBySlug = Object.fromEntries(cats.map((c) => [c.slug, c]));
  if (!catsBySlug.bike || !catsBySlug.auto || !catsBySlug.car || !catsBySlug.bus) {
    console.error('Run full prisma seed first (categories missing)');
    process.exit(1);
  }
  await seedBilaspurDemo(prisma, { catsBySlug, ensureUser });
  try {
    const { restoreOnlinePartners } = require('../src/services/restoreOnlinePartners');
    await restoreOnlinePartners();
  } catch (e) {
    console.warn('Redis restore skipped:', e.message);
  }
  console.log('Bilaspur test data ready.');
  console.log('  City hail: Gol Bazar, Bus Stand, Railway, Vyapar Vihar, Mall, Torwa, …');
  console.log('  Multicity: Bilaspur → Bhatapara → Baloda Bazar → Raipur');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
