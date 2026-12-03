#!/usr/bin/env node
/**
 * One-off: migrate attrs already applied; run seed against Render Neon (direct URL).
 * Usage: node scripts/seed-render-demo.js
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const secretsPath = path.join(__dirname, '../deploy/render-demo/SECRETS.local.md');
const raw = fs.readFileSync(secretsPath, 'utf8');
// Prefer pooled (runtime) — often reachable when direct compute host is blocked
const pooled = raw.match(/DATABASE_URL \(pooled, runtime\):\s*\n(postgresql:\/\/\S+)/);
const direct = raw.match(/DATABASE_URL \(direct, migrations\):\s*\n(postgresql:\/\/\S+)/);
const url = (pooled || direct)?.[1]?.trim();
if (!url) {
  console.error('Could not parse DATABASE_URL from SECRETS.local.md');
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.NODE_ENV = 'development';
console.log('Seeding Render Neon via', new URL(url).hostname, '…');
const r = spawnSync('node', ['prisma/seed.js'], {
  cwd: path.join(__dirname, '..'),
  env: process.env,
  stdio: 'inherit',
});
process.exit(r.status || 0);
