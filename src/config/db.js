const { PrismaClient } = require('@prisma/client');
const config = require('./index');

/**
 * Adds pool settings to a Postgres URL unless it already has them.
 * Total connections = DB_CONNECTION_LIMIT × processes × servers — keep that under what Postgres
 * (or PgBouncer / RDS Proxy in front of it) allows. Behind PgBouncer add `pgbouncer=true`.
 */
function withPool(url) {
  if (!url) return url;
  const add = [];
  if (!/[?&]connection_limit=/.test(url)) add.push(`connection_limit=${config.dbConnectionLimit}`);
  if (!/[?&]pool_timeout=/.test(url)) add.push('pool_timeout=10');
  if (!add.length) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${add.join('&')}`;
}

const prisma = new PrismaClient({
  ...(config.databaseUrl && { datasourceUrl: withPool(config.databaseUrl) }),
  log:
    config.env === 'development'
      ? [{ emit: 'event', level: 'warn' }, { emit: 'stdout', level: 'error' }]
      : [{ emit: 'stdout', level: 'error' }],
});

if (config.env === 'development') {
  prisma.$on('warn', (e) => {
    console.warn('[prisma]', e.message);
  });
}

module.exports = prisma;
module.exports.withPool = withPool;
