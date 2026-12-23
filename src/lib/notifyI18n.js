/**
 * Backward-compatible facade — prefer `require('./i18n')` for new code.
 * Keys like `ride.completed.title` still work (mapped to notify.*).
 */
module.exports = require('./i18n');
