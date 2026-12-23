/**
 * Post-KYC Vehicle Registration for bus/car (fleet / operator setup).
 * Persists wizard progress on Vehicle.fleetProfile + fleetSetupComplete.
 */
const prisma = require('../config/db');

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function seatingTypeFromProfile(data = {}) {
  const raw = String(data?.seating?.seatingType || data?.seatingType || '')
    .toLowerCase()
    .trim();
  if (!raw) return undefined;
  if (raw === 'sleeper') return 'SLEEPER';
  if (raw === 'semi' || raw.includes('semi')) return 'SEMI_SLEEPER';
  if (raw === 'mix' || raw.includes('sleeper')) return 'SEMI_SLEEPER';
  return 'SEATER';
}

function isAcFromProfile(data = {}) {
  const climate = String(data?.busType?.climate || '').toUpperCase();
  if (climate.includes('AC') && !climate.includes('NON')) return true;
  if (climate.includes('NON')) return false;
  return undefined;
}

function seatsFromProfile(data = {}) {
  const cap = data?.capacity || {};
  const seated = Number(cap.seated);
  const lower = Number(cap.lower) || 0;
  const upper = Number(cap.upper) || 0;
  const total = Number.isFinite(seated) ? seated + lower + upper : Number(cap.rcCap);
  if (!Number.isFinite(total) || total < 1) return undefined;
  return Math.min(80, Math.floor(total));
}

async function getActiveVehicle(driverId) {
  return prisma.vehicle.findFirst({
    where: { driverId, isActive: true },
    orderBy: { createdAt: 'desc' },
    include: { category: true },
  });
}

function present(vehicle) {
  if (!vehicle) return null;
  const profile = vehicle.fleetProfile && typeof vehicle.fleetProfile === 'object' ? vehicle.fleetProfile : {};
  return {
    vehicleId: vehicle.id,
    fleetSetupComplete: Boolean(vehicle.fleetSetupComplete),
    steps: profile.steps && typeof profile.steps === 'object' ? profile.steps : {},
    data: profile.data && typeof profile.data === 'object' ? profile.data : {},
    complete: Boolean(vehicle.fleetSetupComplete || profile.complete),
  };
}

async function getSetup(driverId) {
  const vehicle = await getActiveVehicle(driverId);
  if (!vehicle) throw bad('Add a vehicle before Vehicle Registration', 404);
  return present(vehicle);
}

/**
 * Merge wizard patches onto fleetProfile and optionally mark complete.
 * Also mirrors known fields onto Vehicle columns used by route trips / listings.
 */
async function saveSetup(driverId, { steps, data, complete, patchData } = {}) {
  const vehicle = await getActiveVehicle(driverId);
  if (!vehicle) throw bad('Add a vehicle before Vehicle Registration', 404);

  const prev =
    vehicle.fleetProfile && typeof vehicle.fleetProfile === 'object' ? vehicle.fleetProfile : {};
  const nextData = {
    ...(prev.data && typeof prev.data === 'object' ? prev.data : {}),
    ...(data && typeof data === 'object' ? data : {}),
    ...(patchData && typeof patchData === 'object' ? patchData : {}),
  };
  const nextSteps = {
    ...(prev.steps && typeof prev.steps === 'object' ? prev.steps : {}),
    ...(steps && typeof steps === 'object' ? steps : {}),
  };
  const done = complete === true || Boolean(prev.complete && complete !== false);
  const fleetProfile = {
    ...prev,
    steps: nextSteps,
    data: nextData,
    complete: done,
    updatedAt: new Date().toISOString(),
  };

  const columnPatch = {};
  const operatorName =
    nextData?.operator?.brand ||
    nextData?.operator?.legalName ||
    nextData?.ownership?.ownerName;
  if (operatorName) columnPatch.operatorName = String(operatorName).trim().slice(0, 120);

  const seatingType = seatingTypeFromProfile(nextData);
  if (seatingType !== undefined) columnPatch.seatingType = seatingType;

  const seats = seatsFromProfile(nextData);
  if (seats !== undefined) columnPatch.seats = seats;

  const isAc = isAcFromProfile(nextData);
  if (isAc !== undefined) columnPatch.isAc = isAc;

  const vd = nextData.vehicleDetails || {};
  if (vd.make) columnPatch.make = String(vd.make).trim();
  if (vd.model) columnPatch.model = String(vd.model).trim();
  if (vd.fuel) columnPatch.fuelType = String(vd.fuel).trim().toUpperCase();
  if (vd.year) {
    const y = Number(vd.year);
    if (Number.isFinite(y) && y >= 1980 && y <= 2100) columnPatch.year = Math.floor(y);
  }

  const updated = await prisma.vehicle.update({
    where: { id: vehicle.id },
    data: {
      fleetProfile,
      fleetSetupComplete: done,
      ...columnPatch,
    },
    include: { category: true },
  });
  return present(updated);
}

module.exports = { getSetup, saveSetup, present };
