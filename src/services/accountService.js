const prisma = require('../config/db');
const locationStore = require('./locationStore');

const OPEN_RIDE_STATUSES = ['REQUESTED', 'SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'];

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/**
 * Self-service account deletion (App Store / Play requirement).
 * Personal data is removed and the phone number is released; rides, payments and
 * wallet ledger rows stay (anonymised) for tax and dispute records.
 */
async function deleteAccount(user) {
  if (['ADMIN', 'SUPER_ADMIN'].includes(user.role)) {
    throw bad('Admin accounts are removed by a super admin', 403);
  }

  const rideOwner = [
    user.customer && { customerId: user.customer.id },
    user.driver && { driverId: user.driver.id },
  ].filter(Boolean);
  if (rideOwner.length) {
    const open = await prisma.ride.count({ where: { OR: rideOwner, status: { in: OPEN_RIDE_STATUSES } } });
    if (open) throw bad('Finish or cancel your current ride before deleting your account', 409);
  }
  if (user.customer) {
    const booked = await prisma.routeBooking.count({
      where: { customerId: user.customer.id, status: { in: ['CONFIRMED', 'WAITLIST', 'BOARDED'] } },
    });
    if (booked) throw bad('Cancel or finish your route trip bookings before deleting your account', 409);
  }
  if (user.driver) {
    const trips = await prisma.routeTrip.count({
      where: { driverId: user.driver.id, status: { in: ['SCHEDULED', 'RUNNING'] } },
    });
    if (trips) throw bad('Cancel or finish your published route trips before deleting your account', 409);
  }

  const wallet = user.wallet ?? (await prisma.wallet.findUnique({ where: { userId: user.id } }));
  const balance = Number(wallet?.balance || 0);
  if (balance < 0) throw bad(`Please clear pending dues of ₹${Math.abs(balance)} first`, 409);
  if (user.driver) {
    const pending = await prisma.withdrawalRequest.count({ where: { driverId: user.driver.id, status: 'PENDING' } });
    if (pending) throw bad('Wait until your pending withdrawal is paid before deleting your account', 409);
    if (balance > 0) throw bad(`Withdraw your wallet balance of ₹${balance} before deleting your account`, 409);
  } else if (balance > 0) {
    throw bad(`Your wallet still has ₹${balance}. Contact support for a refund before deleting your account`, 409);
  }

  await prisma.$transaction(async (tx) => {
    // phone → null frees the number for re-registration (Postgres UNIQUE allows many nulls).
    // Never store deleted-{uuid} — that leaks the backend id into ride history UIs.
    await tx.user.update({
      where: { id: user.id },
      data: {
        phone: null,
        email: null,
        name: 'Deleted user',
        avatarUrl: null,
        fcmToken: null,
        googleId: null,
        isActive: false,
      },
    });
    if (user.customer) {
      await tx.customer.update({
        where: { id: user.customer.id },
        data: {
          aadhaarHash: null,
          aadhaarLast4: null,
          aadhaarVerifiedAt: null,
          dob: null,
          gender: 'UNSPECIFIED',
        },
      });
    }
    if (user.driver) {
      await tx.driver.update({
        where: { id: user.driver.id },
        data: {
          isOnline: false,
          currentLat: null,
          currentLng: null,
          lastLocationAt: null,
          bankAccountName: null,
          bankAccountNo: null,
          bankIfsc: null,
          address: null,
          pinCode: null,
          dob: null,
          gender: 'UNSPECIFIED',
          panNumber: null,
          panVerifiedAt: null,
          aadhaarHash: null,
          aadhaarLast4: null,
          aadhaarVerifiedAt: null,
          kycRemarks: null,
        },
      });
      await tx.driverBankAccount.deleteMany({ where: { driverId: user.driver.id } });
      // Drop KYC file refs so deleted accounts cannot be reconstructed from docs
      await tx.kycDocument.deleteMany({ where: { driverId: user.driver.id } });
    }
    await tx.notification.deleteMany({ where: { userId: user.id } });
    await tx.emergencyContact.deleteMany({ where: { userId: user.id } });
  });
  await require('./auditService').record({ userId: user.id, role: user.role }, {
    action: 'ACCOUNT_DELETED',
    entity: 'User',
    entityId: user.id,
    meta: { role: user.role },
  });

  if (user.driver) {
    const prev = await locationStore.removePartner(user.driver.id).catch(() => null);
    const presence = require('./partnerPresence');
    presence.broadcastDown(prev);
    presence.broadcastCityDelta(prev || { driverId: user.driver.id, city: user.driver.city }, 'down');
  }
  return { deleted: true };
}

module.exports = { deleteAccount };
