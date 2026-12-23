/**
 * Partner app Rewards → detail pages (health / accident / medicine).
 * Admin → Settings can override; empty fields fall back to app i18n.
 */
const OFFER_IDS = ['health', 'accident', 'medicine'];

const DEFAULT_OFFERS = [
  {
    id: 'health',
    active: true,
    cardTitle: 'Health Insurance',
    cardSub: 'For you and your family',
    pageTitle: 'Insurance',
    heroTitle: 'HEALTH INSURANCE',
    heroWhy: 'Why Clinikk?',
    bullets: [
      '24*7 Insurance support by Clinikk Health Assistants in 11 vernacular languages.',
      'Flat 20% discount on medicines and lab tests.',
    ],
    benefitsTitle: 'Benefits of the Insurance',
    benefits: [
      { line1: 'Covid and other insurance', line2Before: 'coverage of upto ', bold: '₹3 Lakhs', line2After: '' },
      { line1: 'Cashless insurance in more than', line2Before: '', bold: '6000+ hospitals', line2After: '' },
      { line1: 'Accidental hospitalization', line2Before: 'coverage from ', bold: 'Day 1', line2After: '' },
    ],
    agreeTerms: 'I have read and agreed to Terms of the medical assistance scheme.',
    termsUrl: '',
    proceedTitle: 'Request received',
    proceedBody: 'Our team will help you with enrolment. You can also chat with Support anytime.',
  },
  {
    id: 'accident',
    active: true,
    cardTitle: 'Accidental Insurance',
    cardSub: 'Stay protected on ride',
    pageTitle: 'Insurance',
    heroTitle: 'ACCIDENTAL INSURANCE',
    heroWhy: 'Why this cover?',
    bullets: [
      'On-trip accidental protection while you drive with Path Mitra.',
      'Cashless treatment support at network hospitals for covered events.',
    ],
    benefitsTitle: 'Benefits of Accidental Cover',
    benefits: [
      { line1: 'Personal accident cover', line2Before: 'upto ', bold: '₹5 Lakhs', line2After: '' },
      { line1: 'Hospitalization for', line2Before: '', bold: 'ride-related injuries', line2After: '' },
      { line1: '24×7 claim assistance', line2Before: 'via ', bold: 'partner support', line2After: '' },
    ],
    agreeTerms: 'I have read and agreed to the accidental insurance terms.',
    termsUrl: '',
    proceedTitle: 'Request received',
    proceedBody: 'Our team will help you with accidental cover enrolment. Chat Support anytime.',
  },
  {
    id: 'medicine',
    active: true,
    cardTitle: 'Medicine Discount',
    cardSub: 'Up to 10% discount on medicines at Apollo medicals.',
    pageTitle: 'Rewards',
    heroTitle: 'MEDICINE DISCOUNT',
    heroWhy: 'Partner pharmacy benefit',
    bullets: [
      'Up to 10% off on medicines at Apollo medicals with your partner ID.',
      'Show your Path Mitra partner ID at checkout to redeem.',
    ],
    benefitsTitle: 'Benefits of the Discount',
    benefits: [
      { line1: 'Save on medicines', line2Before: 'upto ', bold: '10% off', line2After: '' },
      { line1: 'Redeem at', line2Before: '', bold: 'Apollo medicals', line2After: '' },
      { line1: 'Valid with', line2Before: 'your ', bold: 'partner ID', line2After: '' },
    ],
    agreeTerms: 'I have read and agreed to the medicine discount terms.',
    termsUrl: '',
    proceedTitle: 'Request received',
    proceedBody: 'Our team will share how to redeem your medicine discount. Chat Support anytime.',
  },
];

function cleanBenefit(b = {}) {
  return {
    line1: String(b.line1 || '').trim().slice(0, 120),
    line2Before: String(b.line2Before || '').trim().slice(0, 80),
    bold: String(b.bold || '').trim().slice(0, 60),
    line2After: String(b.line2After || '').trim().slice(0, 80),
  };
}

function cleanOffer(raw = {}, fallback = {}) {
  const id = OFFER_IDS.includes(raw.id) ? raw.id : fallback.id;
  const base = DEFAULT_OFFERS.find((o) => o.id === id) || fallback || DEFAULT_OFFERS[0];
  const bulletsIn = Array.isArray(raw.bullets) ? raw.bullets : base.bullets;
  const benefitsIn = Array.isArray(raw.benefits) && raw.benefits.length ? raw.benefits : base.benefits;
  return {
    id,
    active: raw.active !== false,
    cardTitle: String(raw.cardTitle ?? base.cardTitle ?? '').trim().slice(0, 80),
    cardSub: String(raw.cardSub ?? base.cardSub ?? '').trim().slice(0, 160),
    pageTitle: String(raw.pageTitle ?? base.pageTitle ?? '').trim().slice(0, 40),
    heroTitle: String(raw.heroTitle ?? base.heroTitle ?? '').trim().slice(0, 60),
    heroWhy: String(raw.heroWhy ?? base.heroWhy ?? '').trim().slice(0, 80),
    bullets: bulletsIn.map((x) => String(x || '').trim().slice(0, 220)).filter(Boolean).slice(0, 4),
    benefitsTitle: String(raw.benefitsTitle ?? base.benefitsTitle ?? '').trim().slice(0, 80),
    benefits: benefitsIn.map(cleanBenefit).filter((b) => b.line1 || b.bold).slice(0, 5),
    agreeTerms: String(raw.agreeTerms ?? base.agreeTerms ?? '').trim().slice(0, 220),
    termsUrl: String(raw.termsUrl ?? base.termsUrl ?? '').trim().slice(0, 300),
    proceedTitle: String(raw.proceedTitle ?? base.proceedTitle ?? '').trim().slice(0, 80),
    proceedBody: String(raw.proceedBody ?? base.proceedBody ?? '').trim().slice(0, 300),
  };
}

function normalizePartnerRewards(value) {
  const saved = value && typeof value === 'object' ? value : {};
  const list = Array.isArray(saved.offers) ? saved.offers : [];
  const byId = Object.fromEntries(list.filter((o) => o && o.id).map((o) => [o.id, o]));
  return {
    offers: DEFAULT_OFFERS.map((def) => cleanOffer(byId[def.id] || def, def)),
  };
}

module.exports = {
  OFFER_IDS,
  DEFAULT_OFFERS,
  normalizePartnerRewards,
  partnerRewardsDefaults: { offers: DEFAULT_OFFERS },
};
