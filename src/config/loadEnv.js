const path = require('path');
const fs = require('fs');

/**
 * Loads .env.prod when NODE_ENV=production, otherwise .env.dev.
 * Values already in the process environment win (PM2, CI, docker).
 */
function loadEnv() {
  if (process.env.NODE_ENV === 'test') return null;
  const name = process.env.NODE_ENV === 'production' ? '.env.prod' : '.env.dev';
  const file = path.join(__dirname, '..', '..', name);
  if (fs.existsSync(file)) require('dotenv').config({ path: file });
  return file;
}

loadEnv();

module.exports = { loadEnv };
