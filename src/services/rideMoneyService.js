/**
 * The only ways support can move money, and only for a specific completed ride:
 *  - refund the passenger (to their wallet), at most what they paid, once per ride;
 *    optionally recovered from the partner, at most what the partner earned on that ride
 *  - waive our commission on the ride (credited to the partner), once per ride
 * There is no free-form "add / remove balance" anywhere.
 */
const prisma = require('../config/db');
const walletService = require('./walletService');

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const round2 = (n) => Number(Number(n).toFixed(2));
const POSTPAID = ['CASH', 'UPI'];

async function loadRide(rideId) {
  const ride = await prisma.ride.findUnique({
    where: { id: String(rideId) },
    include: {
      customer: { select: { userId: true } },
      driver: { select: { id: true, userId: true } },
    },
  });
  if (!ride) throw bad('Ride not found', 404);
  return ride;
}

/** What the passenger actually paid for this ride (0 if a cash/UPI fare was never collected) */
function paidByPassenger(ride) {
  if (POSTPAID.includes(ride.paymentMethod) && ride.paymentStatus !== 'PAID') return 0;
  return round2(Math.max(0, Number(ride.finalFare || 0) - Number(ride.discountAmt || 0)));
}

/** Validates a refund request; used when it is asked for and again when it is approved */
async function checkRefund(rideId, amount) {
  const ride = await loadRide(rideId);
  if (ride.status !== 'COMPLETED') throw bad('Only completed rides can be refunded', 409);
  if (ride.refundAmt > 0) throw bad(`This ride was already refunded ₹${ride.refundAmt}`, 409);
  const paid = paidByPassenger(ride);
  if (paid <= 0) throw bad('The passenger has not paid anything for this ride', 409);
  const value = round2(amount);
  if (!(value > 0)) throw bad('Enter the refund amount');
  if (value > paid) throw bad(`At most ₹${paid} can be refunded — that is what the passenger paid`);
  return { ride, value, paid };
}

async function refundRide(rideId, { amount, reason, chargePartner }, adminUserId) {
  const { ride, value } = await checkRefund(rideId, amount);

  const passengerWallet = await walletService.ensureWallet(ride.customer.userId);
  const partnerWallet = ride.driver?.userId ? await walletService.ensureWallet(ride.driver.userId) : null;
  const recoveredWanted =
    chargePartner && ride.driver?.userId
      ? round2(Math.min(value, Number(ride.driverEarning || 0)))
      : 0;

  const claimedFirst = await prisma.ride.updateMany({
    where: { id: ride.id, refundAmt: 0 },
    data: { refundAmt: value, refundedAt: new Date(), refundReason: String(reason).slice(0, 300) },
  });
  if (claimedFirst.count === 0) throw bad('This ride was already refunded', 409);

  const paidVia = String(ride.paidVia || ride.paymentMethod || '').toUpperCase();
  const upiPaid = paidVia.includes('UPI') || String(ride.paymentMethod).toUpperCase() === 'UPI';
  let creditPassengerWallet = !upiPaid || String(ride.paymentMethod).toUpperCase() === 'WALLET';
  if (upiPaid && String(ride.paymentMethod).toUpperCase() !== 'CASH') {
    const prepaid = require('./prepaidPayService');
    const rz = await prepaid.refundRideUpi(ride, value, `Refund for ${ride.rideNumber}: ${reason}`);
    creditPassengerWallet = Boolean(rz.fallbackWallet) || rz.refunded <= 0;
  }

  // Passenger credit + optional partner recovery in ONE transaction
  const recovered = await walletService.withLockedWallets(
    [passengerWallet.id, partnerWallet?.id],
    async (tx, locked) => {
      if (creditPassengerWallet) {
        await walletService.creditInTx(
          tx,
          passengerWallet.id,
          value,
          'REFUND',
          ride.id,
          `Refund for ${ride.rideNumber}: ${reason}`,
          null,
          adminUserId,
          {
            _locked: locked,
            ledger: 'SUPPORT_REFUNDS',
            notify: {
              title: 'Refund added to your wallet',
              body: `₹${value} refunded for ride ${ride.rideNumber}.`,
              data: {
                type: 'WALLET',
                rideId: ride.id,
                i18nTitleKey: 'notify.wallet.refund.title',
                i18nBodyKey: 'notify.wallet.refund.body',
                i18nVars: { amount: value, rideNumber: ride.rideNumber },
              },
            },
          }
        );
      }

      if (recoveredWanted > 0 && partnerWallet) {
        await walletService.debitInTx(
          tx,
          partnerWallet.id,
          recoveredWanted,
          'REFUND_RECOVERY',
          ride.id,
          `Passenger refund on ${ride.rideNumber}: ${reason}`,
          adminUserId,
          {
            _locked: locked,
            allowNegative: true,
            driverId: ride.driver.id,
            notify: {
              title: 'Fare refunded to passenger',
              body: `₹${recoveredWanted} for ${ride.rideNumber} was taken back: ${reason}`,
              data: { type: 'WALLET', rideId: ride.id },
            },
          }
        );
        return recoveredWanted;
      }
      return 0;
    }
  );

  return { rideId: ride.id, refunded: value, recoveredFromPartner: recovered };
}

async function checkWaiver(rideId) {
  const ride = await loadRide(rideId);
  if (ride.status !== 'COMPLETED') throw bad('Only completed rides can have commission waived', 409);
  if (ride.commissionWaivedAt) throw bad('Commission on this ride was already waived', 409);
  const amount = round2(ride.commissionAmt || 0);
  if (amount <= 0) throw bad('No commission was taken on this ride', 409);
  if (!ride.driver?.userId) throw bad('This ride has no partner', 409);
  return { ride, amount };
}

async function waiveCommission(rideId, { reason }, adminUserId) {
  const { ride, amount } = await checkWaiver(rideId);
  const partnerWallet = await walletService.ensureWallet(ride.driver.userId);

  await prisma.$transaction(async (tx) => {
    const claimed = await tx.ride.updateMany({
      where: { id: ride.id, commissionWaivedAt: null },
      data: { commissionWaivedAt: new Date() },
    });
    if (claimed.count === 0) throw bad('Commission on this ride was already waived', 409);

    await walletService.creditInTx(
      tx,
      partnerWallet.id,
      amount,
      'COMMISSION_WAIVER',
      ride.id,
      `Commission waived on ${ride.rideNumber}: ${reason}`,
      ride.driver.id,
      adminUserId,
      {
        notify: {
          title: 'Commission returned',
          body: `₹${amount} commission on ${ride.rideNumber} was added back to your wallet.`,
          data: { type: 'WALLET', rideId: ride.id },
        },
      }
    );
  });
  return { rideId: ride.id, waived: amount };
}

module.exports = { paidByPassenger, checkRefund, refundRide, checkWaiver, waiveCommission };
