/**
 * Ride GPS trail housekeeping on the month-partitioned "RideLocation" table.
 *
 * ensurePartitions()   keeps this month + MONTHS_AHEAD months created (before rows arrive,
 *                      so the default partition never blocks a new month)
 * dropExpiredMonths()  for each month fully older than the retention window:
 *                      detach → export to S3 as gzip NDJSON (if ARCHIVE_S3_BUCKET) →
 *                      put back points of rides under legal hold → drop.
 *                      Dropping a month is one catalog change instead of millions of deletes.
 * Exports land at s3://<bucket>/<prefix>/ride_location/month=YYYY-MM/part-00001.ndjson.gz
 * (Athena-readable; one object per 50k points so memory stays flat).
 */
const zlib = require('zlib');
const prisma = require('../config/db');
const config = require('../config');

const MONTHS_AHEAD = 2;
const PAGE = 50000;
const PART_RE = /^RideLocation_(\d{4})(\d{2})$/;

const monthStart = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const addMonths = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
const partName = (d) => `RideLocation_${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const isoDay = (d) => d.toISOString().slice(0, 10);

async function isPartitioned() {
  const rows = await prisma.$queryRaw`
    SELECT 1 FROM pg_partitioned_table pt JOIN pg_class c ON c.oid = pt.partrelid WHERE c.relname = 'RideLocation'`;
  return rows.length > 0;
}

async function listMonths() {
  const rows = await prisma.$queryRaw`
    SELECT c.relname AS name FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'RideLocation'`;
  return rows
    .map((r) => r.name)
    .filter((n) => PART_RE.test(n))
    .map((name) => {
      const [, y, m] = name.match(PART_RE);
      return { name, start: new Date(Date.UTC(Number(y), Number(m) - 1, 1)) };
    })
    .sort((a, b) => a.start - b.start);
}

async function ensurePartitions(now = new Date()) {
  if (!(await isPartitioned())) return { partitioned: false };
  const have = new Set((await listMonths()).map((m) => m.name));
  const created = [];
  for (let i = 0; i <= MONTHS_AHEAD; i += 1) {
    const start = addMonths(monthStart(now), i);
    const name = partName(start);
    if (have.has(name)) continue;
    try {
      // Identifiers come from a fixed pattern above, values are bound
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "RideLocation" FOR VALUES FROM ('${isoDay(start)}') TO ('${isoDay(addMonths(start, 1))}')`
      );
      created.push(name);
    } catch (e) {
      // Rows for this month already sit in the default partition (clock skew); needs a manual move
      console.error(`[partitions] could not create ${name}: ${e.message}`);
    }
  }
  return { partitioned: true, created };
}

function s3() {
  const { S3Client } = require('@aws-sdk/client-s3');
  return new S3Client({ region: config.aws.region });
}

async function exportTable(table, monthLabel) {
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const client = s3();
  let lastAt = new Date(0);
  let lastId = '';
  let part = 0;
  let rows = 0;
  for (;;) {
    const page = await prisma.$queryRawUnsafe(
      `SELECT * FROM "${table}" WHERE ("recordedAt", "id") > ($1, $2) ORDER BY "recordedAt", "id" LIMIT ${PAGE}`,
      lastAt,
      lastId
    );
    if (!page.length) break;
    part += 1;
    rows += page.length;
    const body = zlib.gzipSync(page.map((r) => JSON.stringify(r)).join('\n'));
    await client.send(
      new PutObjectCommand({
        Bucket: config.archive.s3Bucket,
        Key: `${config.archive.prefix}/ride_location/month=${monthLabel}/part-${String(part).padStart(5, '0')}.ndjson.gz`,
        Body: body,
        ContentType: 'application/x-ndjson',
        ContentEncoding: 'gzip',
        ServerSideEncryption: 'AES256',
      })
    );
    const last = page[page.length - 1];
    lastAt = last.recordedAt;
    lastId = last.id;
  }
  return { rows, parts: part };
}

/**
 * @param {number} retentionDays  points older than this go (whole months only)
 * @param {string[]} keepRideIds  rides under legal hold — their points are kept in the live table
 */
async function dropExpiredMonths(retentionDays, keepRideIds = []) {
  if (!(await isPartitioned())) return { partitioned: false };
  const cutoff = new Date(Date.now() - retentionDays * 86400000);
  const done = [];
  for (const m of await listMonths()) {
    if (addMonths(m.start, 1) > cutoff) continue;
    const label = `${m.start.getUTCFullYear()}-${String(m.start.getUTCMonth() + 1).padStart(2, '0')}`;
    await prisma.$executeRawUnsafe(`ALTER TABLE "RideLocation" DETACH PARTITION "${m.name}"`);
    let exported = null;
    if (config.archive.s3Bucket) {
      try {
        exported = await exportTable(m.name, label);
      } catch (e) {
        // Keep the data: re-attach and try again next run
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "RideLocation" ATTACH PARTITION "${m.name}" FOR VALUES FROM ('${isoDay(m.start)}') TO ('${isoDay(addMonths(m.start, 1))}')`
        );
        console.error(`[partitions] archive of ${m.name} failed, kept: ${e.message}`);
        continue;
      }
    }
    if (keepRideIds.length) {
      // The month is detached, so these rows route to the default partition
      await prisma.$executeRawUnsafe(
        `INSERT INTO "RideLocation" SELECT * FROM "${m.name}" WHERE "rideId" = ANY($1::text[])`,
        keepRideIds
      );
    }
    await prisma.$executeRawUnsafe(`DROP TABLE "${m.name}"`);
    done.push({ month: label, exported });
  }
  return { partitioned: true, dropped: done };
}

/** Read notifications older than `days` (unread ones stay until read) */
async function trimNotifications(days) {
  const cutoff = new Date(Date.now() - days * 86400000);
  let removed = 0;
  for (;;) {
    const n = await prisma.$executeRaw`
      DELETE FROM "Notification" WHERE "id" IN (
        SELECT "id" FROM "Notification" WHERE "isRead" = true AND "createdAt" < ${cutoff} LIMIT 5000
      )`;
    removed += Number(n);
    if (Number(n) < 5000) break;
  }
  return removed;
}

module.exports = { isPartitioned, listMonths, ensurePartitions, dropExpiredMonths, trimNotifications, partName };
