const { scrubPublicPayload } = require('../lib/presentPublic');

/**
 * API envelope.
 * Errors may include a stable `code` (e.g. INSUFFICIENT_BALANCE) so clients
 * can translate via their own catalogs. `message` remains a human fallback.
 */
function success(res, data = null, message = 'OK', status = 200) {
  return res.status(status).json({ success: true, message, data: scrubPublicPayload(data) });
}

/**
 * fail(res, message, status?, errors?, code?)
 * fail(res, { message, status, errors, code, vars })
 */
function fail(res, messageOrOpts = 'Error', status = 400, errors = null, code = null) {
  let message = messageOrOpts;
  let st = status;
  let errs = errors;
  let errCode = code;
  let vars = null;

  if (messageOrOpts && typeof messageOrOpts === 'object' && !Array.isArray(messageOrOpts)) {
    message = messageOrOpts.message || 'Error';
    st = messageOrOpts.status != null ? messageOrOpts.status : 400;
    errs = messageOrOpts.errors != null ? messageOrOpts.errors : null;
    errCode = messageOrOpts.code != null ? messageOrOpts.code : null;
    vars = messageOrOpts.vars || null;
  }

  const body = { success: false, message, errors: errs };
  if (errCode) body.code = String(errCode);
  if (vars && typeof vars === 'object') body.vars = vars;
  return res.status(st).json(body);
}

module.exports = { success, fail };
