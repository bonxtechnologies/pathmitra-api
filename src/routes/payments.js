const express = require('express');
const config = require('../config');
const paymentService = require('../services/paymentService');
const prepaidPayService = require('../services/prepaidPayService');
const { authenticate } = require('../middleware/auth');
const { success } = require('../utils/response');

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

const UPI_APP_IDS = {
  gpay: 'google_pay',
  google_pay: 'google_pay',
  phonepe: 'phonepe',
  paytm: 'paytm',
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * Map ?prefer= to Razorpay prefill + display.
 * Do NOT filter UPI to a single app (e.g. only google_pay): in WebView / Test Mode
 * Razorpay often cannot detect that intent app → "No appropriate payment method found".
 * Prefer UPI (and order apps when possible); keep card-only filter for Add card.
 */
function checkoutPrefer(raw) {
  const prefer = String(raw || '').toLowerCase();
  if (prefer === 'card') {
    return {
      method: 'card',
      config: {
        display: {
          blocks: {
            card: { name: 'Pay using Card', instruments: [{ method: 'card' }] },
          },
          sequence: ['block.card'],
          preferences: { show_default_blocks: false },
        },
      },
    };
  }
  const upiApp = UPI_APP_IDS[prefer] || null;
  if (prefer === 'upi' || upiApp) {
    // Prefer UPI checkout. Do not lock to one app — WebView often cannot detect
    // GPay/PhonePe intents, which made Razorpay show "No appropriate payment method found".
    return {
      method: 'upi',
      config: {
        display: {
          hide: [{ method: 'card' }, { method: 'netbanking' }, { method: 'wallet' }, { method: 'emi' }],
          blocks: {
            upi: {
              name: 'Pay using UPI',
              instruments: [{ method: 'upi', flows: ['intent', 'collect'] }],
            },
          },
          sequence: ['block.upi'],
          preferences: { show_default_blocks: false },
        },
      },
    };
  }
  return { method: null, config: null };
}

/**
 * Hosted checkout for Expo apps (opened in an in-app WebView).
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

    // Hosted checkout: wallet top-up + scheduled prepaid (never ride/route collect QRs)
    if (!prepaidPayService.isCheckoutPurpose(payment.purpose)) {
      return res.status(404).send('<h3>Payment link expired</h3>');
    }
    if (!config.isProd && !config.allowPaymentSimulation && !paymentService.isLive()) {
      return res.status(503).send('<h3>Payments are not configured</h3>');
    }

    const live = paymentService.isLive();
    const { method, config: rzpConfig } = checkoutPrefer(req.query.prefer);
    const checkoutDesc =
      payment.purpose === 'WALLET_TOPUP' ? 'Wallet top-up' : 'Seat / trip payment';
    // Unauthenticated page: do not embed phone/email in HTML (user fills at Razorpay)
    const data = {
      key: config.razorpay.keyId,
      orderId: payment.razorpayOrderId,
      amount: Math.round(payment.amount * 100),
      paymentId: payment.id,
      returnUrl,
      customerId: payment.user?.razorpayCustomerId || null,
      prefill: {
        name: payment.user?.name || '',
        contact: '',
        email: '',
        ...(method ? { method } : {}),
      },
      config: rzpConfig,
    };

    res.type('html').send(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Path Mitra · Payment</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;background:#fff;font-family:-apple-system,system-ui,sans-serif;color:#0f172a}
.wrap{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center}
.spin{width:36px;height:36px;border:3px solid #dcfce7;border-top-color:#16A34A;border-radius:50%;animation:s .7s linear infinite;margin-bottom:16px}
@keyframes s{to{transform:rotate(360deg)}}
.brand{font-size:15px;font-weight:700;color:#16A34A;margin:0 0 6px}
.amt{font-size:28px;font-weight:800;letter-spacing:-.5px;margin:0 0 8px}
.muted{font-size:13px;color:#64748b;margin:0}
button{display:none;margin-top:20px;background:#16A34A;color:#fff;border:0;border-radius:12px;padding:14px 28px;font-size:16px;font-weight:700}
button.show{display:inline-block}
</style>
${live ? '<script src="https://checkout.razorpay.com/v1/checkout.js"></script>' : ''}
</head>
<body><div class="wrap">
<div class="spin" id="spin"></div>
<p class="brand">Path Mitra</p>
<p class="amt">₹${esc(payment.amount)}</p>
<p class="muted" id="hint">${live ? 'Opening secure payment…' : 'Test mode — simulating payment'}</p>
<button type="button" id="pay">${live ? 'Pay securely' : 'Simulate payment'}</button>
</div>
<script>
var d=${JSON.stringify(data).replace(/</g, '\\u003c')};
function back(q){var u=d.returnUrl+(d.returnUrl.indexOf('?')>-1?'&':'?')+new URLSearchParams(q).toString();location.href=u;}
function openPay(){
${
  live
    ? `var opts={key:d.key,order_id:d.orderId,amount:d.amount,currency:'INR',name:'Path Mitra',description:${JSON.stringify(checkoutDesc)},theme:{color:'#16A34A'},prefill:d.prefill||{},
handler:function(r){back({status:'success',paymentId:d.paymentId,razorpay_order_id:r.razorpay_order_id,razorpay_payment_id:r.razorpay_payment_id,razorpay_signature:r.razorpay_signature});},
modal:{ondismiss:function(){back({status:'cancelled',paymentId:d.paymentId});}}};
if(d.config){opts.config=d.config;}
if(d.customerId){opts.customer_id=d.customerId;}
var rzp=new Razorpay(opts);
rzp.on('payment.failed',function(){back({status:'failed',paymentId:d.paymentId});});
try{rzp.open();}catch(e){document.getElementById('hint').textContent='Tap below to continue';document.getElementById('pay').className='show';document.getElementById('spin').style.display='none';}`
    : `back({status:'success',paymentId:d.paymentId,razorpay_order_id:d.orderId||''});`
}
}
document.getElementById('pay').onclick=openPay;
setTimeout(openPay, 120);
</script></body></html>`);
  } catch (e) {
    next(e);
  }
});

router.post('/prepaid/confirm', authenticate, async (req, res, next) => {
  try {
    const result = await prepaidPayService.confirmPrepaid(req.user.id, req.body || {});
    return success(res, result, 'Payment confirmed');
  } catch (e) {
    next(e);
  }
});

router.get('/prepaid/:paymentId/status', authenticate, async (req, res, next) => {
  try {
    const result = await prepaidPayService.pollPrepaidStatus(req.user.id, req.params.paymentId);
    return success(res, result);
  } catch (e) {
    next(e);
  }
});

module.exports = { router, razorpayWebhook };
