/**
 * SMS delivery — provider chosen by SMS_PROVIDER (console | sns | msg91 | brevo).
 * India requires DLT-registered sender ID + template for transactional SMS.
 */
const config = require('../config');
const breaker = require('../lib/breaker');

let snsClient = null;
function sns() {
  if (!snsClient) {
    const { SNSClient } = require('@aws-sdk/client-sns');
    snsClient = new SNSClient({ region: config.aws.region });
  }
  return snsClient;
}

function toE164(phone) {
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return String(phone).startsWith('+') ? String(phone) : `+${digits}`;
}

async function sendViaSns(phone, message) {
  const { PublishCommand } = require('@aws-sdk/client-sns');
  const attrs = {
    'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: config.sms.snsSmsType },
    'AWS.SNS.SMS.SenderID': { DataType: 'String', StringValue: config.sms.senderId },
  };
  if (config.sms.dltEntityId) {
    attrs['AWS.MM.SMS.EntityId'] = { DataType: 'String', StringValue: config.sms.dltEntityId };
  }
  if (config.sms.dltTemplateId) {
    attrs['AWS.MM.SMS.TemplateId'] = { DataType: 'String', StringValue: config.sms.dltTemplateId };
  }
  const out = await breaker.run(
    'sms',
    (abortSignal) =>
      sns().send(new PublishCommand({ PhoneNumber: toE164(phone), Message: message, MessageAttributes: attrs }), { abortSignal }),
    6000
  );
  return { provider: 'sns', id: out.MessageId };
}

async function sendOtpViaMsg91(phone, code) {
  if (!config.sms.msg91AuthKey || !config.sms.msg91TemplateId) {
    throw new Error('MSG91_AUTH_KEY and MSG91_TEMPLATE_ID are required');
  }
  const res = await breaker.fetch('sms', 'https://control.msg91.com/api/v5/flow', {
    method: 'POST',
    headers: { authkey: config.sms.msg91AuthKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      template_id: config.sms.msg91TemplateId,
      short_url: '0',
      recipients: [{ mobiles: toE164(phone).replace('+', ''), otp: code }],
    }),
  }, 6000);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.type === 'error') {
    throw new Error(`MSG91 failed: ${body.message || res.status}`);
  }
  return { provider: 'msg91', id: body.request_id || null };
}

async function sendViaBrevo(phone, message) {
  if (!config.sms.brevoApiKey) {
    throw new Error('BREVO_API_KEY is required');
  }
  const sender = String(config.sms.brevoSender || 'PTHMTR').replace(/[^A-Za-z0-9]/g, '').slice(0, 11) || 'PTHMTR';
  const res = await breaker.fetch(
    'sms',
    'https://api.brevo.com/v3/transactionalSMS/send',
    {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': config.sms.brevoApiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender,
        recipient: toE164(phone),
        content: message,
        type: 'transactional',
        tag: 'otp',
        unicodeEnabled: /[^\x00-\x7F]/.test(message),
      }),
    },
    6000
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Brevo SMS failed: ${body.message || body.code || res.status}`);
  }
  return { provider: 'brevo', id: body.messageId ? String(body.messageId) : null };
}

async function sendOtp(phone, code) {
  const minutes = config.otp.expiryMinutes;
  const message = `${code} is your Path Mitra India verification code. Valid for ${minutes} minutes. Do not share it with anyone.`;
  switch (config.sms.provider) {
    case 'sns':
      return sendViaSns(phone, message);
    case 'msg91':
      return sendOtpViaMsg91(phone, code);
    case 'brevo':
      return sendViaBrevo(phone, message);
    default:
      if (config.isProd) {
        console.error('[sms] SMS_PROVIDER=console in production — OTP not delivered');
      }
      console.log(`[sms:console] ${toE164(phone)} → ${message}`);
      return { provider: 'console', id: null };
  }
}

/**
 * Free-text alert SMS (SOS). SNS and Brevo send it as-is; MSG91 needs a DLT flow template, so until one is
 * registered the message is logged instead of silently dropped.
 */
async function sendText(phone, message) {
  if (config.sms.provider === 'sns') return sendViaSns(phone, message);
  if (config.sms.provider === 'brevo') return sendViaBrevo(phone, message);
  console.log(`[sms:${config.sms.provider === 'msg91' ? 'msg91-no-template' : 'console'}] ${toE164(phone)} → ${message}`);
  return { provider: 'console', id: null };
}

module.exports = { sendOtp, sendText, toE164 };
