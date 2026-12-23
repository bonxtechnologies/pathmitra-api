/**
 * Early locale from Accept-Language. After authenticate, Customer.locale wins
 * (see auth middleware + localeFromReq).
 */
const { localeFromAcceptLanguage } = require('../lib/i18n');

function attachLocale(req, _res, next) {
  req.locale = localeFromAcceptLanguage(req.headers['accept-language']);
  next();
}

module.exports = { attachLocale };
