/**
 * One-off: post ledger journals for wallet history recorded before the ledger existed.
 * Safe to run again (every journal is idempotent by reference).
 *
 *   npm run ledger:backfill                  # .env.dev
 *   NODE_ENV=production npm run ledger:backfill
 */
require('../src/config/loadEnv');
const prisma = require('../src/config/db');
const ledger = require('../src/services/ledgerService');

(async () => {
  const out = await ledger.backfill({ log: (m) => console.log(`[ledger] ${m}`) });
  console.log('[ledger] backfill done', out);
  const tb = await ledger.trialBalance();
  console.log(`[ledger] trial balance total ${tb.total} (${tb.balanced ? 'balanced' : 'NOT balanced'})`);
  const mism = await ledger.walletMismatches(10);
  console.log(`[ledger] wallets not matching the ledger: ${mism.length}${mism.length ? ' (first 10 shown)' : ''}`);
  mism.forEach((m) => console.log('  ', m));
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error('[ledger] backfill failed:', e.message);
  await prisma.$disconnect();
  process.exit(1);
});
