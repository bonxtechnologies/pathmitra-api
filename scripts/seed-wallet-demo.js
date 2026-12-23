/**
 * One-shot: fill Rohit (9810011223) wallet with demo ledger for Wallet tab UI.
 * Usage: node scripts/seed-wallet-demo.js
 */
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const PHONE = '9810011223';
const TARGET_BALANCE = 1250;

async function main() {
  const user = await prisma.user.findFirst({
    where: { phone: PHONE, role: 'CUSTOMER' },
    include: { wallet: true },
  });
  if (!user?.wallet) {
    throw new Error(`Passenger ${PHONE} / wallet not found — run npm run seed first`);
  }

  const walletId = user.wallet.id;
  const at = (days, h = 10, m = 0) => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    d.setHours(h, m, 0, 0);
    return d;
  };

  const rows = [
    { type: 'REFERRAL_CREDIT', amount: 200, notes: "From friend's first ride", reference: 'demo-w-ref-1', createdAt: at(0, 8, 12) },
    { type: 'RIDE_DEBIT', amount: -180, notes: 'Ride to Connaught Place', reference: 'demo-w-ride-1', createdAt: at(1, 11, 18) },
    { type: 'TOPUP', amount: 500, notes: 'Added via UPI', reference: 'demo-w-topup-1', createdAt: at(2, 9, 40) },
    { type: 'PROMO_CREDIT', amount: 50, notes: 'WELCOME50 cashback', reference: 'demo-w-promo-1', createdAt: at(3, 10, 0) },
    { type: 'RIDE_DEBIT', amount: -72, notes: 'Gol Bazar → Bus Stand', reference: 'demo-w-ride-2', createdAt: at(4, 16, 40) },
    { type: 'REFUND', amount: 68, notes: 'Cancelled ride PM-BSP-C1', reference: 'demo-w-refund-1', createdAt: at(5, 19, 12) },
    { type: 'TOPUP', amount: 1000, notes: 'Wallet top-up', reference: 'demo-w-topup-2', createdAt: at(6, 14, 30) },
    { type: 'RIDE_DEBIT', amount: -95, notes: 'Vyapar Vihar → Railway Station', reference: 'demo-w-ride-3', createdAt: at(7, 18, 22) },
    { type: 'PROMO_CREDIT', amount: 25, notes: 'Weekend ride reward', reference: 'demo-w-promo-2', createdAt: at(8, 12, 5) },
    { type: 'RIDE_DEBIT', amount: -420, notes: 'Bilaspur → Sipat', reference: 'demo-w-ride-4', createdAt: at(9, 9, 15) },
    { type: 'REFERRAL_CREDIT', amount: 200, notes: 'Friend completed first trip', reference: 'demo-w-ref-2', createdAt: at(11, 15, 40) },
    { type: 'TOPUP', amount: 300, notes: 'Wallet top-up', reference: 'demo-w-topup-3', createdAt: at(12, 10, 8) },
  ];

  let created = 0;
  for (const row of rows) {
    const existing = await prisma.walletTransaction.findFirst({
      where: { walletId, reference: row.reference, type: row.type },
    });
    if (existing) continue;
    await prisma.walletTransaction.create({
      data: {
        walletId,
        type: row.type,
        amount: row.amount,
        balanceAfter: TARGET_BALANCE,
        reference: row.reference,
        notes: row.notes,
        createdAt: row.createdAt,
      },
    });
    created += 1;
  }

  await prisma.wallet.update({
    where: { id: walletId },
    data: { balance: TARGET_BALANCE },
  });

  const total = await prisma.walletTransaction.count({ where: { walletId } });
  console.log(`Wallet demo ready for ${PHONE}`);
  console.log(`  balance  ₹${TARGET_BALANCE}`);
  console.log(`  txns     ${total} total (${created} new demo rows)`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
