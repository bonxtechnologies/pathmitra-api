const express = require('express');
const { authenticate, requireRoles } = require('../middleware/auth');
const { success, fail } = require('../utils/response');
const referralService = require('../services/referralService');

const router = express.Router();

/** Passenger + partner referral dashboards (same-role invites only). */
router.use(authenticate, requireRoles('CUSTOMER', 'DRIVER'));

/** Dashboard for Add Friend tab */
router.get('/me', async (req, res, next) => {
  try {
    const data = await referralService.dashboard(req.user.id);
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

/** Friends list with status filter */
router.get('/friends', async (req, res, next) => {
  try {
    const status = String(req.query.status || 'ALL').toUpperCase();
    if (!['ALL', 'PENDING', 'COMPLETED'].includes(status)) {
      return fail(res, 'status must be ALL, PENDING, or COMPLETED');
    }
    const data = await referralService.listFriends(req.user.id, status, {
      limit: req.query.limit,
      offset: req.query.offset,
    });
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

/** My Earnings */
router.get('/earnings', async (req, res, next) => {
  try {
    const data = await referralService.earnings(req.user.id, {
      limit: req.query.limit,
      offset: req.query.offset,
    });
    return success(res, data);
  } catch (e) {
    next(e);
  }
});

/** Claim a code for the signed-in user (if they signed up without one) */
router.post('/claim', async (req, res, next) => {
  try {
    const code = String(req.body?.code || req.body?.referralCode || '').trim();
    if (!code) return fail(res, 'Referral code is required');
    const row = await referralService.claimOnSignup(req.user.id, code);
    if (!row) return fail(res, 'Invalid or already used referral code');
    return success(res, { id: row.id, status: row.status }, 'Referral linked');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
