#!/usr/bin/env node
require('../src/config/loadEnv');
const prisma = require('../src/config/db');

(async () => {
  const userId = process.argv[2] || '38a12fc8-f993-4048-82aa-cc1d54d497f7';
  const rows = await prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 3,
  });
  console.log(JSON.stringify(rows, null, 2));
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
