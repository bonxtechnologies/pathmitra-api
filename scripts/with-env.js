#!/usr/bin/env node
/**
 * Runs a command with .env.dev (or .env.prod when NODE_ENV=production) loaded.
 * Needed for the Prisma CLI, which only reads a plain .env on its own.
 *   node scripts/with-env.js prisma migrate dev
 */
require('../src/config/loadEnv');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: node scripts/with-env.js <command> [...args]');
  process.exit(1);
}
const result = spawnSync(args[0], args.slice(1), { stdio: 'inherit', shell: process.platform === 'win32' });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
