/**
 * Read-only Prisma client for heavy, slightly-stale-is-fine reads: admin lists, reports,
 * audit log, support lookup. Points at a Postgres read replica when DATABASE_READ_URL is set,
 * otherwise it is the primary client (so local dev and small deploys need nothing extra).
 *
 * Never use it for anything that is followed by a write decision (wallets, bookings, KYC).
 */
const config = require('./index');
const primary = require('./db');

let reader = primary;

if (config.databaseReadUrl) {
  const { PrismaClient } = require('@prisma/client');
  reader = new PrismaClient({ datasourceUrl: primary.withPool(config.databaseReadUrl), log: [{ emit: 'stdout', level: 'error' }] });
}

module.exports = reader;
