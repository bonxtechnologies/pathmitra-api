#!/usr/bin/env node
require('../src/config/loadEnv');
const config = require('../src/config');
const prisma = require('../src/config/db');

(async () => {
  console.log({
    otpDevMode: config.otp.devMode,
    bootstrap: config.adminBootstrapPhones,
  });
  const admins = await prisma.user.findMany({
    where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } },
    select: { phone: true, role: true, isActive: true, name: true },
    take: 20,
  });
  console.log('admins', admins);
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
