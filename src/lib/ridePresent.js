/**
 * Ride payloads leaving the API. Partners never receive the start PIN.
 */
const rideSelfieService = require('../services/rideSelfieService');
const rideService = require('../services/rideService');
const parcelTrackService = require('../services/parcelTrackService');
const parcelMediaService = require('../services/parcelMediaService');

function stripSecrets(ride) {
  if (!ride || typeof ride !== 'object') return ride;
  const { startPin, passengerSelfieUrl, partnerSelfieUrl, ...rest } = ride;
  return rest;
}

/** Offer / nearby / socket request: name only, no PIN, no receiver phone. */
function presentOffer(ride, extra = {}) {
  if (!ride) return ride;
  const clean = parcelMediaService.stripOfferParcel(stripSecrets(ride));
  return {
    ...clean,
    ...extra,
    customer: { user: { name: ride.riderName || ride.customer?.user?.name || null } },
    riderName: ride.riderName || null,
    riderPhone: undefined,
    receiverPhone: undefined,
    parcelDesc: undefined,
    parcelPhotoUrls: undefined,
    parcelVideoUrl: undefined,
  };
}

async function presentRide(ride, { hideStartPin = false, asReceiver = false, asPartner = false } = {}) {
  if (!ride) return ride;
  const safety = await rideSelfieService.safetyCfg();
  let gated = await rideSelfieService.withGate(ride, safety);
  if ((hideStartPin || asReceiver || asPartner) && gated && typeof gated === 'object') {
    gated = stripSecrets(gated);
  } else if (gated && !gated.startPin && ride.id) {
    const pin = await rideService.ensureStartPin(ride);
    gated = { ...gated, startPin: pin };
  }
  if (gated && !asReceiver && ['ARRIVED', 'DRIVER_ARRIVING'].includes(gated.status)) {
    gated = {
      ...gated,
      pickupVerified: await rideService.isPickupVerified(gated.id),
    };
  }
  if (asReceiver && gated) {
    gated = parcelTrackService.presentCityForReceiver(gated);
    if (gated && String(gated.type || ride.type || '').toUpperCase() === 'PARCEL') {
      const dropPin = await rideService.ensureReceiverDropPin({ ...ride, ...gated });
      gated = { ...gated, receiverDropPin: dropPin, startPin: null };
    }
  } else if (gated && String(gated.type || ride.type || '').toUpperCase() === 'PARCEL') {
    // Sender never sees the drop OTP — receiver (or track link) holds it
    gated = { ...gated, receiverDropPin: undefined };
  }
  if (asPartner && gated) {
    gated = parcelMediaService.stripPartnerParcel(gated);
    if (String(gated.type || ride.type || '').toUpperCase() === 'PARCEL' && gated.customer) {
      gated = {
        ...gated,
        customer: {
          ...gated.customer,
          user: gated.customer.user
            ? { ...gated.customer.user, phone: undefined }
            : gated.customer.user,
        },
      };
    }
  }
  return gated;
}

module.exports = { stripSecrets, presentOffer, presentRide };
