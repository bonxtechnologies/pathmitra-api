/**
 * What one party of a ride may see about the other. Never include bank details, KYC remarks,
 * push tokens, emails or wallets here — these objects go to the other app and over sockets.
 */
const PARTY_USER = { select: { id: true, name: true, phone: true, avatarUrl: true } };

const PARTNER_PUBLIC = {
  select: { id: true, userId: true, city: true, user: PARTY_USER },
};

const PASSENGER_PUBLIC = {
  select: { id: true, userId: true, user: PARTY_USER },
};

/** Ride with both parties, safe to return to either of them */
const RIDE_PUBLIC_INCLUDE = {
  driver: PARTNER_PUBLIC,
  vehicle: { include: { category: true } },
  category: true,
  customer: PASSENGER_PUBLIC,
};

module.exports = { PARTY_USER, PARTNER_PUBLIC, PASSENGER_PUBLIC, RIDE_PUBLIC_INCLUDE };
