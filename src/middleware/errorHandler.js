const config = require('../config');
const { fail } = require('../utils/response');
const { t, hasKey, localeFromReq } = require('../lib/i18n');

const PRISMA_STATUS = { P2002: 409, P2025: 404, P2003: 400, P2028: 503 };
const PRISMA_CODE = { P2002: 'ALREADY_EXISTS', P2025: 'NOT_FOUND', P2003: 'VALIDATION', P2028: 'TIMEOUT' };

function isAppCode(code) {
  return typeof code === 'string' && code.length > 0 && !/^P\d{4}$/.test(code) && code !== 'TOKEN_EXPIRED';
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  let status = err.status || err.statusCode || PRISMA_STATUS[err.code] || 500;
  if (err.type === 'entity.too.large') status = 413;
  if (err.type === 'entity.parse.failed') status = 400;

  if (status >= 500) {
    console.error(`[error] ${req.method} ${req.originalUrl} rid=${req.id || '-'}`, err);
  }

  const locale = localeFromReq(req);
  let code = null;
  if (PRISMA_CODE[err.code]) code = PRISMA_CODE[err.code];
  else if (isAppCode(err.code)) code = err.code;
  else if (status === 401) code = 'UNAUTHORIZED';
  else if (status === 403) code = 'FORBIDDEN';
  else if (status === 404) code = 'NOT_FOUND';
  else if (status === 429) code = 'RATE_LIMITED';
  else if (status >= 500) code = 'INTERNAL';

  let message = err.message || 'Internal server error';
  if (code && hasKey(locale, `errors.${code}`)) {
    message = t(locale, `errors.${code}`, err.vars || {});
  } else if (status >= 500 && config.isProd) {
    message = t(locale, 'errors.INTERNAL');
  }

  return fail(res, message, status, err.errors || null, code);
}

module.exports = { errorHandler };
