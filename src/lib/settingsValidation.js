/**
 * Settings that end up on the public website and in the apps are checked before they are saved:
 * links must be https:// (or a path on our own site) so a javascript:/data: link can never be
 * planted in a button, and every value has a size cap.
 */
const MAX_VALUE_BYTES = 48 * 1024;

const BRAND_URLS = [
  'websiteUrl', 'termsUrl', 'privacyUrl',
  'playStorePassenger', 'appStorePassenger', 'playStorePartner', 'appStorePartner',
  'facebookUrl', 'instagramUrl', 'xUrl', 'linkedinUrl', 'youtubeUrl',
];
const BRAND_PHONES = ['supportPhone', 'whatsappNumber', 'emergencyNumber'];

const bad = (message) => Object.assign(new Error(message), { status: 400 });

function isHttpsUrl(v) {
  try {
    const u = new URL(String(v));
    return u.protocol === 'https:' && Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** https:// URL or a path on our own site ("/services"), never "//evil.com" */
function isSafeLink(v) {
  const s = String(v).trim();
  return isHttpsUrl(s) || /^\/(?!\/)[\w\-./?=&#%]*$/.test(s);
}

function validateSetting(key, value) {
  if (JSON.stringify(value ?? null).length > MAX_VALUE_BYTES) throw bad('This setting is too large');

  if (key === 'brand' && value && typeof value === 'object') {
    for (const f of BRAND_URLS) {
      if (value[f] && !isHttpsUrl(value[f])) throw bad(`${f} must be a full https:// link`);
    }
    for (const f of BRAND_PHONES) {
      if (value[f] && !/^[+\d][\d\s-]{2,19}$/.test(String(value[f]).trim())) throw bad(`${f} must be a phone number`);
    }
    if (value.supportEmail && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(String(value.supportEmail))) {
      throw bad('supportEmail must be an email address');
    }
  }

  if (key === 'announcement' && value && typeof value === 'object') {
    if (value.link && !isSafeLink(value.link)) throw bad('Announcement link must start with https:// or /');
    if (value.text && String(value.text).length > 200) throw bad('Announcement text is limited to 200 characters');
  }

  if (key === 'kyc' && value && typeof value === 'object') {
    const mode = String(value.verificationMode || '').toUpperCase();
    if (mode && !['MANUAL', 'DIGILOCKER'].includes(mode)) {
      throw bad('KYC verificationMode must be MANUAL or DIGILOCKER');
    }
  }

  if (key === 'content' && value && typeof value === 'object') {
    if (value.faqs && (!Array.isArray(value.faqs) || value.faqs.length > 30)) {
      throw bad('FAQs must be a list of at most 30 items');
    }
    for (const f of value.faqs || []) {
      if (!f || typeof f !== 'object') throw bad('Each FAQ needs a question and answer');
      if (String(f.q || '').length > 200) throw bad('FAQ questions are limited to 200 characters');
      if (String(f.a || '').length > 1200) throw bad('FAQ answers are limited to 1200 characters');
    }
    for (const field of ['heroSubtitle', 'footerDesc', 'aboutShort', 'tagline']) {
      if (value[field] && String(value[field]).length > 600) throw bad(`${field} is too long`);
    }
    if (value.apps && typeof value.apps === 'object') {
      const msg = String(value.apps.maintenanceMessage || '');
      if (msg.length > 300) throw bad('Maintenance message is limited to 300 characters');
    }
  }
}

module.exports = { validateSetting, isHttpsUrl, isSafeLink };
