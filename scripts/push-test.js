#!/usr/bin/env node
/**
 * Send a rich test push (+ inbox) to a customer with a registered device token.
 *
 *   node scripts/with-env.js node scripts/push-test.js
 *   node scripts/with-env.js node scripts/push-test.js --type=WALLET
 *   node scripts/with-env.js node scripts/push-test.js --phone=9876543210
 *   node scripts/with-env.js node scripts/push-test.js --userId=<uuid>
 */
require('../src/config/loadEnv');

const prisma = require('../src/config/db');
const notificationService = require('../src/services/notificationService');
const { isPushToken } = notificationService;

function arg(name, fallback = null) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const SAMPLE_IMAGE =
  'https://images.unsplash.com/photo-1449965408869-eaa3f722e40d?auto=format&fit=crop&w=1200&q=80';

const PRESETS = {
  OFFER: {
    title: 'Weekend offer',
    body: 'Book now — PATH50 saves ₹50 on your next city ride.',
    data: { type: 'OFFER', couponCode: 'PATH50' },
  },
  WALLET: {
    title: 'Wallet topped up',
    body: '₹100 added to your Path Mitra wallet. Tap to view the transaction.',
    data: { type: 'WALLET' },
  },
  BROADCAST: {
    title: 'Path Mitra update',
    body: 'New partners are online near you. Open notifications for details.',
    data: { type: 'BROADCAST' },
  },
};

async function main() {
  const type = String(arg('type', 'OFFER')).toUpperCase();
  const imageUrl = arg('image', SAMPLE_IMAGE);
  const phone = arg('phone');
  const userId = arg('userId');
  const preset = PRESETS[type] || PRESETS.OFFER;

  let user = null;
  if (userId) {
    user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, phone: true, role: true, fcmToken: true },
    });
  } else if (phone) {
    const digits = String(phone).replace(/\D/g, '').slice(-10);
    user = await prisma.user.findFirst({
      where: { phone: { endsWith: digits }, role: 'CUSTOMER' },
      select: { id: true, phone: true, role: true, fcmToken: true },
      orderBy: { updatedAt: 'desc' },
    });
  } else {
    user = await prisma.user.findFirst({
      where: { role: 'CUSTOMER', fcmToken: { not: null }, isActive: true },
      select: { id: true, phone: true, role: true, fcmToken: true },
      orderBy: { updatedAt: 'desc' },
    });
  }

  if (!user) {
    console.error('No customer found. Pass --phone= or --userId=, or register a push token from the app first.');
    process.exit(1);
  }

  const promo = ['OFFER', 'BROADCAST', 'PROMO', 'PROMOTION'].includes(String(preset.data.type || type).toUpperCase());
  const data = promo ? { ...preset.data, imageUrl } : { ...preset.data };

  // Attach latest wallet txn / ride so deep links can open detail screens
  if (String(data.type).toUpperCase() === 'WALLET') {
    const wallet = await prisma.wallet.findUnique({ where: { userId: user.id }, select: { id: true } });
    if (wallet) {
      const txn = await prisma.walletTransaction.findFirst({
        where: { walletId: wallet.id },
        orderBy: { createdAt: 'desc' },
        select: { id: true, rideId: true, reference: true, type: true },
      });
      if (txn) {
        data.txnId = txn.id;
        if (txn.rideId) data.rideId = txn.rideId;
        if (txn.reference) data.reference = String(txn.reference);
        if (txn.type === 'TOPUP' || !txn.rideId) {
          // pure wallet move → transaction detail (not trip)
          delete data.rideId;
        } else {
          data.status = 'COMPLETED';
        }
      }
    }
  }

  const channelId = data.type === 'RIDE' ? 'rides' : promo ? 'offers' : 'default';
  console.log('[push-test] target', {
    userId: user.id,
    phone: user.phone,
    hasToken: isPushToken(user.fcmToken),
    tokenPreview: user.fcmToken ? `${String(user.fcmToken).slice(0, 16)}…` : null,
    type: data.type,
    imageUrl: promo ? imageUrl : null,
    deepLink: data,
  });

  // Inbox row + immediate FCM/Expo delivery (skip Redis so this script sees the result)
  await prisma.notification.create({
    data: { userId: user.id, title: preset.title, body: preset.body, data },
  });
  const delivered = await notificationService.deliverToUser({
    userId: user.id,
    title: preset.title,
    body: preset.body,
    data,
    channelId,
    imageUrl: promo ? imageUrl : undefined,
  });

  console.log('[push-test] delivered', delivered);
  console.log('[push-test] Lock the phone or background the app to see the banner + image.');
  console.log(
    '[push-test] Tap should open:',
    data.type === 'OFFER'
      ? 'Home (book) with coupon pre-filled'
      : data.type === 'WALLET'
        ? data.rideId
          ? 'Trip receipt / success'
          : data.txnId || data.paymentId
            ? 'Wallet transaction detail'
            : 'Wallet transactions list'
        : 'Notifications'
  );
  process.exit(delivered?.queued ? 0 : 2);
}

main().catch((e) => {
  console.error('[push-test] failed', e);
  process.exit(1);
});
