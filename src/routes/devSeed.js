const express = require('express');
const { spawn } = require('child_process');
const path = require('path');
const config = require('../config');

const router = express.Router();
let running = false;

/**
 * Dev/demo only: refresh schedule + live seed on the Render Neon DB.
 * POST /api/dev/seed  Header: x-dev-seed-token: <JWT_SECRET>
 * Never registered when NODE_ENV=production.
 */
router.post('/seed', (req, res) => {
  if (config.isProd || process.env.NODE_ENV === 'production') {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  const token = req.get('x-dev-seed-token') || '';
  if (!token || token !== config.jwt.secret) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  if (running) {
    return res.status(409).json({ success: false, message: 'Seed already running' });
  }
  running = true;
  const seedPath = path.join(__dirname, '../../prisma/seed.js');
  const child = spawn(process.execPath, [seedPath], {
    cwd: path.join(__dirname, '../..'),
    env: { ...process.env, NODE_ENV: 'development' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[dev-seed] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[dev-seed] ${d}`));
  child.on('close', (code) => {
    running = false;
    console.log(`[dev-seed] finished with code ${code}`);
  });
  child.on('error', (err) => {
    running = false;
    console.error('[dev-seed] failed', err);
  });
  return res.status(202).json({ success: true, message: 'Seed started on Render' });
});

module.exports = router;
