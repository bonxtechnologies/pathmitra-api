/**
 * In-app notification + device push.
 * - Expo tokens (ExponentPushToken[...]) → Expo Push API (uses FCM/APNs under the hood)
 * - Native FCM / web tokens → Firebase Admin SDK
 * User.fcmToken stores whichever token the client registered.
 */
const config = require('../config');
const prisma = require('../config/db');
const queue = require('../lib/queue');
const breaker = require('../lib/breaker');
const firebase = require('../config/firebase');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

const isExpoToken = (t) => /^Expo(nent)?PushToken\[.+\]$/.test(String(t || ''));

/** Native FCM / web push registration tokens (not Expo-wrapped). */
const isFcmToken = (t) => {
  const s = String(t || '').trim();
  if (!s || isExpoToken(s)) return false;
  // Expo rejects short junk; FCM/web tokens are long opaque strings
  return s.length >= 80 && !/\s/.test(s);
};

const isPushToken = (t) => isExpoToken(t) || isFcmToken(t);

async function sendExpoPush(messages) {
  if (!messages.length) return [];
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (config.push.expoAccessToken) headers.Authorization = `Bearer ${config.push.expoAccessToken}`;
  const res = await breaker.fetch('expo', EXPO_PUSH_URL, { method: 'POST', headers, body: JSON.stringify(messages) }, 8000);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Expo push HTTP ${res.status}`);
  return body.data || [];
}

/** Expo / FCM expect string values in `data` — keep inbox JSON rich, stringify for the wire. */
function pushData(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v == null) continue;
    out[k] = typeof v === 'string' ? v : String(v);
  }
  return out;
}

async function sendFcm(token, title, body, data = {}, { channelId = 'default' } = {}) {
  const messaging = firebase.getMessaging();
  if (!messaging) {
    if (!config.isProd) console.log('[push:fcm:skip]', { title, body, reason: 'firebase not configured' });
    return { ok: false, reason: 'no_firebase' };
  }
  try {
    await messaging.send({
      token,
      notification: { title, body },
      data: pushData(data),
      android: {
        priority: 'high',
        notification: {
          channelId: channelId || 'default',
          sound: 'default',
        },
      },
      apns: {
        payload: {
          aps: {
            sound: 'default',
            'content-available': 1,
          },
        },
      },
      webpush: {
        notification: { title, body },
        fcmOptions: {},
      },
    });
    return { ok: true };
  } catch (e) {
    const code = e?.code || e?.errorInfo?.code || '';
    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      return { ok: false, unregister: true };
    }
    throw e;
  }
}

async function pushToUser(user, title, body, data = {}, { channelId = 'default' } = {}) {
  const token = user?.fcmToken;
  if (!config.push.enabled || !isPushToken(token)) {
    if (!config.isProd) console.log('[push:dev]', { userId: user?.id, title, body, data });
    return { queued: false };
  }

  try {
    if (isExpoToken(token)) {
      const [ticket] = await sendExpoPush([
        { to: token, title, body, data: pushData(data), sound: 'default', priority: 'high', channelId },
      ]);
      if (ticket?.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
        await prisma.user.update({ where: { id: user.id }, data: { fcmToken: null } }).catch(() => {});
      }
      return { queued: ticket?.status === 'ok' };
    }

    const result = await sendFcm(token, title, body, data, { channelId });
    if (result.unregister) {
      await prisma.user.update({ where: { id: user.id }, data: { fcmToken: null } }).catch(() => {});
    }
    return { queued: !!result.ok };
  } catch (e) {
    console.error('[push] failed', e.message);
    return { queued: false };
  }
}

/**
 * Stores in the Notification inbox right away; the device push goes through the job queue
 * so the request that triggered it never waits on Expo/FCM.
 */
async function notifyUser(userId, title, body, data = {}, opts = {}) {
  if (opts.store !== false) await prisma.notification.create({ data: { userId, title, body, data } });
  await queue.enqueue('push.user', { userId, title, body, data, channelId: opts.channelId });
  return { queued: true, stored: opts.store !== false };
}

async function deliverToUser({ userId, title, body, data, channelId }) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, fcmToken: true } });
  await pushToUser(user, title, body, data, { channelId: channelId || 'default' });
}

/** Push to many users without inbox rows (broadcasts, ride offers) — split into queued batches */
async function pushMany(userIds, title, body, data = {}, opts = {}) {
  if (!config.push.enabled || !userIds.length) return;
  for (let i = 0; i < userIds.length; i += 500) {
    await queue.enqueue('push.many', { userIds: userIds.slice(i, i + 500), title, body, data, channelId: opts.channelId });
  }
}

async function deliverToMany({ userIds, title, body, data = {}, channelId }) {
  const opts = { channelId };
  const users = await prisma.user.findMany({
    where: { id: { in: userIds }, fcmToken: { not: null } },
    select: { id: true, fcmToken: true },
  });
  const wire = pushData(data);
  const expoMsgs = [];
  const fcmTokens = [];

  for (const u of users) {
    if (isExpoToken(u.fcmToken)) {
      expoMsgs.push({
        to: u.fcmToken,
        title,
        body,
        data: wire,
        sound: 'default',
        priority: 'high',
        channelId: opts.channelId || 'default',
      });
    } else if (isFcmToken(u.fcmToken)) {
      fcmTokens.push(u.fcmToken);
    }
  }

  for (let i = 0; i < expoMsgs.length; i += 100) {
    await sendExpoPush(expoMsgs.slice(i, i + 100));
  }

  const messaging = firebase.getMessaging();
  if (messaging && fcmTokens.length) {
    for (let i = 0; i < fcmTokens.length; i += 500) {
      const batch = fcmTokens.slice(i, i + 500);
      try {
        await messaging.sendEachForMulticast({
          tokens: batch,
          notification: { title, body },
          data: wire,
          android: {
            priority: 'high',
            notification: { channelId: opts.channelId || 'default', sound: 'default' },
          },
        });
      } catch (e) {
        console.error('[push] fcm multicast', e.message);
      }
    }
  }
}

queue.define('push.user', deliverToUser);
queue.define('push.many', deliverToMany);

const RIDE_COPY = {
  ASSIGNED: ['Partner assigned', (r) => `${r.driver?.user?.name || 'Your partner'} is on the way.`],
  DRIVER_ARRIVING: ['Partner arriving', () => 'Your partner is heading to the pickup point.'],
  ARRIVED: ['Partner has arrived', () => 'Your partner is waiting at the pickup point.'],
  IN_PROGRESS: ['Trip started', (r) => `Heading to ${r.dropAddress || 'your drop'}.`],
  COMPLETED: ['Trip completed', (r) => `Fare ₹${Math.round(r.finalFare ?? r.estimatedFare ?? 0)}. Rate your ride.`],
  CANCELLED: ['Ride cancelled', (r) => r.cancelReason || 'Your ride was cancelled.'],
};

/** Notify the other party about a ride status change (never throws) */
function notifyRideStatus(ride, actorUserId) {
  const copy = RIDE_COPY[ride?.status];
  if (!copy) return;
  const data = { type: 'RIDE', rideId: ride.id, status: ride.status };
  const title = copy[0];
  const body = copy[1](ride);
  const customerUserId = ride.customer?.userId || ride.customer?.user?.id;
  const driverUserId = ride.driver?.userId || ride.driver?.user?.id;
  const jobs = [];
  if (customerUserId && customerUserId !== actorUserId) {
    jobs.push(notifyUser(customerUserId, title, body, data, { channelId: 'rides' }));
  }
  if (ride.status === 'CANCELLED' && driverUserId && driverUserId !== actorUserId) {
    jobs.push(notifyUser(driverUserId, 'Ride cancelled', 'The passenger cancelled this ride.', data, { channelId: 'rides' }));
  }
  Promise.all(jobs).catch((e) => console.error('[notify] ride', e.message));
}

module.exports = { notifyUser, pushMany, notifyRideStatus, isExpoToken, isFcmToken, isPushToken };
