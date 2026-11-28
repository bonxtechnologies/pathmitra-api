const express = require('express');
const config = require('../config');
const paymentService = require('../services/paymentService');

const router = express.Router();

/** Mounted with express.raw() in server.js so the HMAC is computed on exact bytes */
async function razorpayWebhook(req, res) {
  const signature = req.headers['x-razorpay-signature'];
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (!paymentService.verifyWebhookSignature(raw, signature)) {
    return res.status(400).json({ success: false, message: 'Invalid signature' });
  }
  try {
    const event = JSON.parse(raw.toString('utf8'));
    const result = await paymentService.handleWebhook(event);
    return res.json({ success: true, ...result });
  } catch (e) {
    console.error('[razorpay:webhook]', e.message);
    // 5xx makes Razorpay retry; settle is idempotent
    return res.status(500).json({ success: false });
  }
}

const RETURN_OK = config.isProd
  ? /^pathmitra(partner)?:\/\//
  : /^(pathmitra(partner)?:\/\/|exp:\/\/|exps:\/\/|http:\/\/localhost)/;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * Hosted checkout for Expo apps (opened in an in-app browser).
 * On completion redirects to returnUrl with razorpay_* params; the app then calls /api/wallet/topup/confirm.
 */
router.get('/checkout/:paymentId', async (req, res, next) => {
  try {
    const payment = await paymentService.getPaymentForCheckout(req.params.paymentId);
    const returnUrl = String(req.query.returnUrl || 'pathmitra://payment');
    if (!payment || payment.status !== 'PENDING') {
      return res.status(404).send('<h3>Payment link expired</h3>');
    }
    if (!RETURN_OK.test(returnUrl)) return res.status(400).send('<h3>Invalid return URL</h3>');

    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://checkout.razorpay.com; " +
        "frame-src https://api.razorpay.com https://checkout.razorpay.com; " +
        "connect-src https://api.razorpay.com https://lumberjack.razorpay.com; img-src * data:; style-src 'unsafe-inline'"
    );

    const live = paymentService.isLive();
    const data = {
      key: config.razorpay.keyId,
      orderId: payment.razorpayOrderId,
      amount: Math.round(payment.amount * 100),
      paymentId: payment.id,
      returnUrl,
    };

    res.type('html').send(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Path Mitra India · Add money</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#0f172a;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.card{text-align:center;padding:32px}.amt{font-size:40px;font-weight:800;margin:12px 0}button{background:#f97316;color:#fff;border:0;border-radius:12px;padding:14px 28px;font-size:16px;font-weight:700}
.muted{color:#94a3b8;font-size:13px;margin-top:16px}</style>
${live ? '<script src="https://checkout.razorpay.com/v1/checkout.js"></script>' : ''}</head>
<body><div class="card"><div>Path Mitra India wallet</div><div class="amt">₹${esc(payment.amount)}</div>
<button id="pay">${live ? 'Pay securely' : 'Simulate successful payment'}</button>
<div class="muted">${live ? 'Secured by Razorpay' : 'Test mode — Razorpay keys not configured'}</div></div>
<script>
var d=${JSON.stringify(data).replace(/</g, '\\u003c')};
function back(q){var u=d.returnUrl+(d.returnUrl.indexOf('?')>-1?'&':'?')+new URLSearchParams(q).toString();location.href=u;}
document.getElementById('pay').onclick=function(){
${live ? `var rzp=new Razorpay({key:d.key,order_id:d.orderId,amount:d.amount,currency:'INR',name:'Path Mitra India',description:'Wallet top-up',theme:{color:'#f97316'},
handler:function(r){back({status:'success',paymentId:d.paymentId,razorpay_order_id:r.razorpay_order_id,razorpay_payment_id:r.razorpay_payment_id,razorpay_signature:r.razorpay_signature});},
modal:{ondismiss:function(){back({status:'cancelled',paymentId:d.paymentId});}}});
rzp.on('payment.failed',function(){back({status:'failed',paymentId:d.paymentId});});rzp.open();`
  : `back({status:'success',paymentId:d.paymentId,razorpay_order_id:d.orderId||''});`}
};
</script></body></html>`);
  } catch (e) {
    next(e);
  }
});

module.exports = { router, razorpayWebhook };
