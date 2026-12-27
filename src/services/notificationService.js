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

/** Rich images are offers / promos only — rides, wallet, payments stay text-only. */
const IMAGE_TYPES = new Set(['OFFER', 'BROADCAST', 'PROMO', 'PROMOTION']);

function isImageType(data = {}, opts = {}) {
  const t = String(opts.type || data.type || '').toUpperCase();
  return IMAGE_TYPES.has(t);
}

/**
 * HTTPS image for Android BigPicture / iOS attachment.
 * Returns null unless the notification type is promotional.
 */
function resolveImageUrl(data = {}, opts = {}) {
  if (!isImageType(data, opts)) return null;
  const raw = opts.imageUrl || data.imageUrl || data.image || null;
  const s = raw != null ? String(raw).trim() : '';
  if (!s) return null;
  // HTTPS preferred (FCM). Allow http for local public notify-image proxy / LAN testing.
  if (!/^https?:\/\//i.test(s)) return null;
  return s;
}

/** Drop image fields from data when the type is not promotional. */
function sanitizePayload(data = {}, opts = {}) {
  const base = { ...(data || {}) };
  const image = resolveImageUrl(base, opts);
  delete base.image;
  delete base.imageUrl;
  if (image) base.imageUrl = image;
  return { payload: base, image };
}

function expoMessage(token, title, body, data, { channelId = 'default', imageUrl } = {}) {
  const channel = channelId || (imageUrl ? 'offers' : 'default');
  const msg = {
    to: token,
    title,
    body,
    data: pushData({
      ...data,
      ...(imageUrl ? { imageUrl, title, message: body, channelId: channel } : {}),
    }),
    sound: 'default',
    priority: 'high',
    channelId: channel,
  };
  if (imageUrl) {
    msg.richContent = { image: imageUrl };
    msg.mutableContent = true;
  }
  return msg;
}

/**
 * Always include a `notification` block — MIUI/Redmi drops data-only pushes.
 * Image URL goes on notification + android.notification so FCM can BigPicture when expanded.
 * When the app is foregrounded, Expo still presents via our patched builder.
 */
function buildFcmMessage(token, title, body, payload, image, channel) {
  const data = pushData({
    ...payload,
    title,
    message: body,
    ...(image ? { imageUrl: image } : {}),
    channelId: channel,
  });

  return {
    token,
    notification: {
      title,
      body,
      ...(image ? { imageUrl: image } : {}),
    },
    data,
    android: {
      priority: 'high',
      ttl: 86400,
      notification: {
        channelId: channel,
        sound: 'default',
        ...(image ? { imageUrl: image } : {}),
      },
    },
    apns: {
      payload: {
        aps: {
          sound: 'default',
          'content-available': 1,
          ...(image ? { 'mutable-content': 1 } : {}),
        },
      },
      ...(image ? { fcmOptions: { imageUrl: image } } : {}),
    },
    webpush: {
      notification: {
        title,
        body,
        ...(image ? { image } : {}),
      },
    },
  };
}

async function sendFcm(token, title, body, data = {}, { channelId = 'default', imageUrl } = {}) {
  const messaging = firebase.getMessaging();
  if (!messaging) {
    if (!config.isProd) console.log('[push:fcm:skip]', { title, body, reason: 'firebase not configured' });
    return { ok: false, reason: 'no_firebase' };
  }
  const { payload, image } = sanitizePayload(data, { imageUrl, type: data.type });
  const channel = channelId || (image ? 'offers' : 'default');
  try {
    await messaging.send(buildFcmMessage(token, title, body, payload, image, channel));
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

async function pushToUser(user, title, body, data = {}, { channelId = 'default', imageUrl } = {}) {
  const token = user?.fcmToken;
  const { payload, image } = sanitizePayload(data, { imageUrl, type: data.type });
  if (!config.push.enabled || !isPushToken(token)) {
    if (!config.isProd) console.log('[push:dev]', { userId: user?.id, title, body, data: payload, image });
    return { queued: false };
  }

  try {
    if (isExpoToken(token)) {
      const [ticket] = await sendExpoPush([
        expoMessage(token, title, body, payload, {
          channelId: channelId || (image ? 'offers' : 'default'),
          imageUrl: image,
        }),
      ]);
      if (ticket?.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
        await prisma.user.update({ where: { id: user.id }, data: { fcmToken: null } }).catch(() => {});
      }
      return { queued: ticket?.status === 'ok' };
    }

    const result = await sendFcm(token, title, body, payload, {
      channelId: channelId || (image ? 'offers' : 'default'),
      imageUrl: image,
    });
    if (result.unregister) {
      await prisma.user.update({ where: { id: user.id }, data: { fcmToken: null } }).catch(() => {});
      return { queued: false, unregister: true };
    }
    if (!config.isProd) {
      console.log('[push:fcm]', {
        userId: user.id,
        ok: !!result.ok,
        type: payload?.type,
        image: !!image,
      });
    }
    return { queued: !!result.ok, via: 'fcm', image: !!image };
  } catch (e) {
    console.error('[push] failed', e.message);
    return { queued: false, error: e.message };
  }
}

/** Passenger-only events must never land on a DRIVER account (shared-device / wrong id). */
const PASSENGER_EVENTS = new Set(['PARTNER_NEAR']);
const PARTNER_ROLES = new Set(['DRIVER']);
const PASSENGER_ROLES = new Set(['CUSTOMER']);

function resolveAudience(data = {}, opts = {}) {
  const raw = String(opts.audience || data.audience || '').toUpperCase();
  if (raw === 'PASSENGER' || raw === 'PARTNER') return raw;
  const event = String(data.event || '').toUpperCase();
  if (PASSENGER_EVENTS.has(event)) return 'PASSENGER';
  return null;
}

function audienceAllows(role, audience) {
  if (!audience) return true;
  if (audience === 'PASSENGER') return PASSENGER_ROLES.has(role);
  if (audience === 'PARTNER') return PARTNER_ROLES.has(role);
  return true;
}

/**
 * Stores in the Notification inbox right away; the device push goes through the job queue
 * so the request that triggered it never waits on Expo/FCM.
 *
 * When i18nTitleKey / i18nBodyKey are set (opts or data), title/body are composed from
 * Customer.locale at send time — same strings go to push + inbox, and keys stay on
 * `data` so the app can re-render after a language switch.
 */
async function notifyUser(userId, title, body, data = {}, opts = {}) {
  const titleKey = opts.i18nTitleKey || data.i18nTitleKey || null;
  const bodyKey = opts.i18nBodyKey || data.i18nBodyKey || null;
  const i18nVars = opts.i18nVars || data.i18nVars || {};
  let finalTitle = title;
  let finalBody = body;
  let dataOut = data;

  if (titleKey || bodyKey) {
    const { t, getUserLocale } = require('../lib/i18n');
    const locale = opts.locale || (await getUserLocale(userId));
    if (titleKey) finalTitle = t(locale, titleKey, i18nVars);
    if (bodyKey) finalBody = t(locale, bodyKey, i18nVars);
    dataOut = {
      ...data,
      ...(titleKey ? { i18nTitleKey: titleKey } : {}),
      ...(bodyKey ? { i18nBodyKey: bodyKey } : {}),
      i18nVars,
    };
  }

  const audience = resolveAudience(dataOut, opts);
  const payloadBase = audience ? { ...dataOut, audience } : dataOut;
  const { payload, image } = sanitizePayload(payloadBase, opts);

  if (audience) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    if (!user || !audienceAllows(user.role, audience)) {
      console.warn('[notify] skipped wrong audience', { userId, role: user?.role, audience, event: data.event });
      return { queued: false, skipped: 'wrong_audience' };
    }
  }

  if (opts.store !== false) {
    await prisma.notification.create({
      data: { userId, title: finalTitle, body: finalBody, data: payload },
    });
  }
  await queue.enqueue('push.user', {
    userId,
    title: finalTitle,
    body: finalBody,
    data: payload,
    channelId: opts.channelId || (image ? 'offers' : 'default'),
    imageUrl: image || undefined,
    audience: audience || undefined,
  });
  return { queued: true, stored: opts.store !== false };
}

async function deliverToUser({ userId, title, body, data, channelId, imageUrl, audience }) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      fcmToken: true,
      role: true,
      customer: { select: { pushUpdates: true } },
    },
  });
  const resolved = resolveAudience(data || {}, { audience });
  if (user && !audienceAllows(user.role, resolved)) {
    return { queued: false, skipped: 'wrong_audience' };
  }
  // Honor passenger ride preference: pushUpdates === false skips device push (inbox still stored).
  // In-ride chat is push-only and always delivered (never an inbox row).
  const isRideChat = String(data?.type || '').toUpperCase() === 'RIDE_CHAT';
  if (
    !isRideChat &&
    user?.role === 'CUSTOMER' &&
    user.customer &&
    user.customer.pushUpdates === false
  ) {
    return { queued: false, skipped: 'pushUpdates_off' };
  }
  const { payload, image } = sanitizePayload(data || {}, { imageUrl, type: data?.type });
  return pushToUser(user, title, body, payload, {
    channelId: channelId || (image ? 'offers' : 'default'),
    imageUrl: image,
  });
}

/** Push to many users without inbox rows (broadcasts, ride offers) — split into queued batches */
async function pushMany(userIds, title, body, data = {}, opts = {}) {
  if (!config.push.enabled || !userIds.length) return;
  const { payload, image } = sanitizePayload(data, opts);
  for (let i = 0; i < userIds.length; i += 500) {
    await queue.enqueue('push.many', {
      userIds: userIds.slice(i, i + 500),
      title,
      body,
      data: payload,
      channelId: opts.channelId || (image ? 'offers' : 'default'),
      imageUrl: image || undefined,
    });
  }
}

async function deliverToMany({ userIds, title, body, data = {}, channelId, imageUrl }) {
  const { payload, image } = sanitizePayload(data, { imageUrl, type: data.type });
  const opts = { channelId: channelId || (image ? 'offers' : 'default'), imageUrl: image };
  const users = await prisma.user.findMany({
    where: { id: { in: userIds }, fcmToken: { not: null } },
    select: { id: true, fcmToken: true },
  });
  const wire = pushData(payload);
  const expoMsgs = [];
  const fcmTokens = [];

  for (const u of users) {
    if (isExpoToken(u.fcmToken)) {
      expoMsgs.push(expoMessage(u.fcmToken, title, body, payload, opts));
    } else if (isFcmToken(u.fcmToken)) {
      fcmTokens.push(u.fcmToken);
    }
  }

  for (let i = 0; i < expoMsgs.length; i += 100) {
    await sendExpoPush(expoMsgs.slice(i, i + 100));
  }

  const messaging = firebase.getMessaging();
  if (messaging && fcmTokens.length) {
    const channel = opts.channelId || (opts.imageUrl ? 'offers' : 'default');
    const base = buildFcmMessage(
      undefined,
      title,
      body,
      payload,
      opts.imageUrl || null,
      channel
    );
    // Multicast uses `tokens` instead of a single `token`
    delete base.token;
    for (let i = 0; i < fcmTokens.length; i += 500) {
      const batch = fcmTokens.slice(i, i + 500);
      try {
        await messaging.sendEachForMulticast({ tokens: batch, ...base });
      } catch (e) {
        console.error('[push] fcm multicast', e.message);
      }
    }
  }
}

queue.define('push.user', deliverToUser);
queue.define('push.many', deliverToMany);

/**
 * Passenger inbox + push for rides — only outcome events.
 * Mid-trip steps (assigned / arriving / arrived / started) stay on the live booking screen.
 * Copy is localized via Customer.locale (en | hi) — see lib/notifyI18n.js.
 */
const RIDE_STATUSES = new Set(['COMPLETED', 'CANCELLED']);

async function resolveCustomerUserId(ride) {
  const fromRel = ride?.customer?.userId || ride?.customer?.user?.id;
  if (fromRel) return fromRel;
  if (!ride?.customerId) return null;
  const row = await prisma.customer.findUnique({
    where: { id: ride.customerId },
    select: { userId: true },
  });
  return row?.userId || null;
}

function rideCopy(locale, ride) {
  const { t } = require('../lib/notifyI18n');
  if (ride.status === 'COMPLETED') {
    // Same payable as settlement / payment UI: gross fare minus coupon discount
    const gross = Number(ride.finalFare ?? ride.estimatedFare ?? 0);
    const payable = Math.max(0, gross - Number(ride.discountAmt || 0));
    const vars = { fare: Math.round(payable) };
    return {
      title: t(locale, 'ride.completed.title', vars),
      body: t(locale, 'ride.completed.body', vars),
      i18nTitleKey: 'notify.ride.completed.title',
      i18nBodyKey: 'notify.ride.completed.body',
      i18nVars: vars,
    };
  }
  if (ride.status === 'CANCELLED') {
    const vars = ride.cancelReason ? { reason: ride.cancelReason } : {};
    return {
      title: t(locale, 'ride.cancelled.title'),
      body: ride.cancelReason
        ? t(locale, 'ride.cancelled.bodyReason', vars)
        : t(locale, 'ride.cancelled.body'),
      i18nTitleKey: 'notify.ride.cancelled.title',
      i18nBodyKey: ride.cancelReason ? 'notify.ride.cancelled.bodyReason' : 'notify.ride.cancelled.body',
      i18nVars: vars,
    };
  }
  return null;
}

/**
 * Honor passenger ride prefs:
 * - smsUpdates → SMS the rider on status change
 * - shareTripStatus + per-contact shareTripUpdates → SMS emergency contacts (live trip follow)
 */
async function deliverRideSmsAndShare(ride, title, body, customerUserId, locale = 'en') {
  if (!customerUserId) return;
  const { t } = require('../lib/notifyI18n');
  const smsService = require('./smsService');
  const [customer, user] = await Promise.all([
    prisma.customer.findUnique({
      where: { userId: customerUserId },
      select: { smsUpdates: true, shareTripStatus: true },
    }),
    prisma.user.findUnique({ where: { id: customerUserId }, select: { phone: true, name: true } }),
  ]);

  const jobs = [];
  if (customer?.smsUpdates !== false && user?.phone) {
    jobs.push(smsService.sendText(user.phone, t(locale, 'sms.line', { title, body })));
  }

  if (customer?.shareTripStatus !== false) {
    const contacts = await prisma.emergencyContact.findMany({
      where: { userId: customerUserId, shareTripUpdates: true },
      select: { phone: true },
    });
    if (contacts.length) {
      const who = user?.name || t(locale, 'sms.contactFallback');
      const shareMsg = t(locale, 'sms.share', { who, title, body });
      for (const c of contacts) {
        jobs.push(smsService.sendText(c.phone, shareMsg));
      }
    }
  }

  if (jobs.length) await Promise.allSettled(jobs);
}

/** Notify the other party about a ride status change (never throws) */
function vehicleNotifyFields(ride) {
  const category = ride?.category || ride?.vehicle?.category || null;
  const slug =
    (typeof category === 'object' && (category.slug || category.categorySlug)) ||
    ride?.categorySlug ||
    null;
  const name =
    (typeof category === 'object' && (category.name || category.slug)) ||
    (typeof category === 'string' ? category : null) ||
    slug;
  return {
    ...(slug ? { categorySlug: String(slug) } : {}),
    ...(name ? { vehicleCategory: String(name) } : {}),
  };
}

/** Same ride + status should land in a user's inbox once (complete retries, double taps). */
async function alreadySentRideStatus(userId, rideId, status, parcelRole) {
  if (!userId || !rideId || !status) return false;
  const rows = await prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: { data: true },
  });
  const wantStatus = String(status).toUpperCase();
  const wantRole = parcelRole ? String(parcelRole) : '';
  return rows.some((row) => {
    const d = row?.data && typeof row.data === 'object' ? row.data : {};
    if (String(d.rideId || '') !== String(rideId)) return false;
    if (String(d.status || '').toUpperCase() !== wantStatus) return false;
    if (String(d.type || '').toUpperCase() !== 'RIDE') return false;
    return String(d.parcelRole || '') === wantRole;
  });
}

function notifyRideStatus(ride, actorUserId) {
  if (!RIDE_STATUSES.has(ride?.status)) return;
  const data = {
    type: 'RIDE',
    rideId: ride.id,
    status: ride.status,
    channel: 'rides',
    ...vehicleNotifyFields(ride),
  };
  const driverUserId = ride.driver?.userId || ride.driver?.user?.id;

  (async () => {
    const { t, getUserLocale } = require('../lib/notifyI18n');
    const customerUserId = await resolveCustomerUserId(ride);
    const locale = customerUserId ? await getUserLocale(customerUserId) : 'en';
    const copy = rideCopy(locale, ride);
    if (!copy) return;
    const { title, body, i18nTitleKey, i18nBodyKey, i18nVars } = copy;
    const i18nData = {
      ...data,
      ...(i18nTitleKey ? { i18nTitleKey, i18nBodyKey, i18nVars: i18nVars || {} } : {}),
    };
    const jobs = [];
    const customerAlready =
      customerUserId ? await alreadySentRideStatus(customerUserId, ride.id, ride.status) : false;
    if (customerUserId && customerUserId !== actorUserId && !customerAlready) {
      jobs.push(notifyUser(customerUserId, title, body, i18nData, { channelId: 'rides' }));
    }
    // Parcel receiver with the app — only after pickup / delivery
    if (
      String(ride.type || '').toUpperCase() === 'PARCEL' &&
      ride.receiverPhone &&
      (ride.status === 'IN_PROGRESS' || ride.status === 'COMPLETED')
    ) {
      try {
        const parcelTrack = require('./parcelTrackService');
        const receiverUserId = await parcelTrack.findReceiverUserIdByPhone(ride.receiverPhone);
        if (
          receiverUserId &&
          receiverUserId !== actorUserId &&
          receiverUserId !== customerUserId &&
          !(await alreadySentRideStatus(receiverUserId, ride.id, ride.status, 'receiver'))
        ) {
          const receiverLocale = await getUserLocale(receiverUserId);
          const parcelKeys =
            ride.status === 'IN_PROGRESS'
              ? {
                  i18nTitleKey: 'notify.parcel.onTheWay.title',
                  i18nBodyKey: 'notify.parcel.onTheWay.body',
                }
              : ride.status === 'COMPLETED'
                ? {
                    i18nTitleKey: 'notify.parcel.delivered.title',
                    i18nBodyKey: 'notify.parcel.delivered.body',
                  }
                : { i18nTitleKey, i18nBodyKey, i18nVars };
          const rTitle = parcelKeys.i18nTitleKey
            ? t(receiverLocale, parcelKeys.i18nTitleKey, parcelKeys.i18nVars || {})
            : title;
          const rBody = parcelKeys.i18nBodyKey
            ? t(receiverLocale, parcelKeys.i18nBodyKey, parcelKeys.i18nVars || {})
            : body;
          jobs.push(
            notifyUser(
              receiverUserId,
              rTitle,
              rBody,
              { ...data, parcelRole: 'receiver', ...parcelKeys, i18nVars: parcelKeys.i18nVars || {} },
              { channelId: 'rides' }
            )
          );
        }
      } catch (e) {
        console.warn('[notify] parcel receiver', e.message);
      }
    }
    if (
      ride.status === 'CANCELLED' &&
      driverUserId &&
      driverUserId !== actorUserId &&
      !(await alreadySentRideStatus(driverUserId, ride.id, ride.status))
    ) {
      // Partner app locale not stored yet — English for drivers
      const fault = String(ride.cancelFault || '').toUpperCase();
      const by = String(ride.cancelledBy || '').toUpperCase();
      const passengerFault = fault === 'PASSENGER' || by === 'CUSTOMER';
      const pTitle = passengerFault
        ? t('en', 'ride.cancelledByPassenger.title')
        : t('en', 'ride.cancelledPartnerFault.title');
      const pBody = passengerFault
        ? t('en', 'ride.cancelledByPassenger.body')
        : ride.cancelReason
          ? String(ride.cancelReason).slice(0, 140)
          : t('en', 'ride.cancelledPartnerFault.body');
      jobs.push(notifyUser(driverUserId, pTitle, pBody, data, { channelId: 'rides' }));
    }
    if (customerUserId && !customerAlready) {
      jobs.push(deliverRideSmsAndShare(ride, title, body, customerUserId, locale));
    }
    await Promise.all(jobs);
  })().catch((e) => console.error('[notify] ride', e.message));
}

/**
 * Notify the parcel receiver (app push if they have an account) and SMS a track link.
 * Never throws.
 */
function notifyParcelReceiver(rideOrBooking, kind = 'onTheWay') {
  (async () => {
    const parcelTrack = require('./parcelTrackService');
    const parcelTrackLink = require('./parcelTrackLinkService');
    const smsService = require('./smsService');
    const { t, getUserLocale } = require('../lib/notifyI18n');
    const phone = parcelTrack.normalizePhone(rideOrBooking?.receiverPhone);
    if (!phone) return;

    const isRoute =
      String(rideOrBooking?.kind || '').toUpperCase() === 'PARCEL' || Boolean(rideOrBooking?.tripId);
    const receiverUserId = await parcelTrack.findReceiverUserIdByPhone(phone);
    const senderUserId = rideOrBooking?.customer?.userId || rideOrBooking?.customer?.user?.id || null;

    let url = null;
    try {
      if (senderUserId) {
        const owner = { id: senderUserId, customer: { id: rideOrBooking.customerId } };
        const link = isRoute
          ? await parcelTrackLink.createForRouteBooking(owner, rideOrBooking.id)
          : await parcelTrackLink.createForCityRide(owner, rideOrBooking.id);
        url = link?.url || null;
      }
    } catch (e) {
      console.warn('[notify] parcel track link', e.message);
    }

    const delivered = kind === 'delivered';
    const titleKey = delivered ? 'notify.parcel.delivered.title' : 'notify.parcel.onTheWay.title';
    const bodyKey = delivered ? 'notify.parcel.delivered.body' : 'notify.parcel.onTheWay.body';

    if (receiverUserId && receiverUserId !== senderUserId) {
      const locale = await getUserLocale(receiverUserId);
      await notifyUser(
        receiverUserId,
        t(locale, titleKey),
        t(locale, bodyKey),
        {
          type: isRoute ? 'ROUTE_BOOKING' : 'RIDE',
          rideId: isRoute ? undefined : rideOrBooking.id,
          bookingId: isRoute ? rideOrBooking.id : undefined,
          parcelRole: 'receiver',
          i18nTitleKey: titleKey,
          i18nBodyKey: bodyKey,
        },
        { channelId: 'rides' }
      );
    }

    if (url) {
      const locale = receiverUserId ? await getUserLocale(receiverUserId) : 'en';
      const sms = t(locale, delivered ? 'notify.parcel.smsDelivered' : 'notify.parcel.smsOnTheWay', { link: url });
      await smsService.sendText(phone, sms);
    }
  })().catch((e) => console.warn('[notify] parcel receiver', e.message));
}

module.exports = {
  notifyUser,
  pushMany,
  notifyRideStatus,
  notifyParcelReceiver,
  deliverToUser,
  isExpoToken,
  isFcmToken,
  isPushToken,
};
