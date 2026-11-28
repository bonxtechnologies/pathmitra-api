const config = require('../config');
const { fail } = require('../utils/response');

const PRISMA_STATUS = { P2002: 409, P2025: 404, P2003: 400 };

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  let status = err.status || err.statusCode || PRISMA_STATUS[err.code] || 500;
  if (err.type === 'entity.too.large') status = 413;
  if (err.type === 'entity.parse.failed') status = 400;

  if (status >= 500) {
    console.error(`[error] ${req.method} ${req.originalUrl} rid=${req.id || '-'}`, err);
  }

  let message = err.message || 'Internal server error';
  if (err.code === 'P2002') message = 'Already exists';
  if (err.code === 'P2025') message = 'Not found';
  if (status >= 500 && config.isProd) message = 'Something went wrong. Please try again.';

  return fail(res, message, status, err.errors || null);
}

module.exports = { errorHandler };
