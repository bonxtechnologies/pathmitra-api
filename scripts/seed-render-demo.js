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
const m = raw.match(/DATABASE_URL \(direct, migrations\):\s*\n(postgresql:\/\/\S+)/);
if (!m) {
  console.error('Could not parse direct DATABASE_URL from SECRETS.local.md');
  process.exit(1);
}
process.env.DATABASE_URL = m[1].trim();
process.env.NODE_ENV = 'development';
console.log('Seeding Render Neon…');
const r = spawnSync('node', ['prisma/seed.js'], {
  cwd: path.join(__dirname, '..'),
  env: process.env,
  stdio: 'inherit',
});
process.exit(r.status || 0);
