/**
 * Ride payloads leaving the API. Partners never receive the start PIN.
 */
const rideSelfieService = require('../services/rideSelfieService');
const rideService = require('../services/rideService');
const parcelTrackService = require('../services/parcelTrackService');

function stripSecrets(ride) {
  if (!ride || typeof ride !== 'object') return ride;
  const { startPin, passengerSelfieUrl, partnerSelfieUrl, ...rest } = ride;
  return rest;
}

/** Offer / nearby / socket request: name only, no PIN, no receiver phone. */
function presentOffer(ride, extra = {}) {
  if (!ride) return ride;
  const clean = stripSecrets(ride);
  return {
    ...clean,
    ...extra,
    customer: { user: { name: ride.customer?.user?.name || null } },
    receiverPhone: undefined,
  };
}

async function presentRide(ride, { hideStartPin = false, asReceiver = false } = {}) {
  if (!ride) return ride;
  const safety = await rideSelfieService.safetyCfg();
  let gated = await rideSelfieService.withGate(ride, safety);
  if ((hideStartPin || asReceiver) && gated && typeof gated === 'object') {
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
  }
  return gated;
}

module.exports = { stripSecrets, presentOffer, presentRide };
