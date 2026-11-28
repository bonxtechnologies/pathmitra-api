/**
 * Default marketing / app content managed from Admin → Settings.
 * Legal terms, privacy policy text, nav chrome and UI layouts stay in the clients (static).
 */
module.exports = {
  tagline: 'Save Fuel, Boost Economy',
  heroTitle: 'Save Fuel,',
  heroHighlight: 'Boost Economy',
  heroSubtitle:
    'Path Mitra helps you travel smarter by sharing rides and saving fuel. Better for your wallet, better for the environment.',
  heroFeatures: [
    { title: 'Save Fuel', desc: 'Reduce fuel consumption' },
    { title: 'Save Money', desc: 'Lower travel expenses' },
    { title: 'Go Green', desc: 'Lower emissions, cleaner tomorrow' },
  ],
  servicesTitle: 'Our Services',
  servicesSubtitle: 'Choose the right ride for your every need',
  howTitle: 'How It Works',
  howSubtitle: 'Four simple steps to a smarter journey',
  howSteps: [
    { title: 'Download the App', desc: 'Install Path Mitra from Play Store or App Store' },
    { title: 'Set Your Ride', desc: 'Enter pickup & drop location and choose your ride' },
    { title: 'Get a Match', desc: 'We find the best rider or shared ride for you' },
    { title: 'Save More', desc: 'Reach your destination safely while saving fuel & money' },
  ],
  safetyTitle: 'Your safety comes first',
  safetySubtitle: 'Verified partners, live tracking and SOS when you need it',
  safetyItems: [
    { title: 'Verified Riders', desc: 'Background checked partners' },
    { title: 'Live Tracking', desc: 'Share live ride location' },
    { title: 'SOS Support', desc: 'One-tap emergency help' },
    { title: '24/7 Support', desc: 'Always here to assist you' },
  ],
  whyTitle: 'Why Path Mitra',
  whySubtitle: 'Smarter travel for people and the planet',
  whyItems: [
    { title: 'Fuel Savings', desc: 'Reduce fuel consumption and travel cost' },
    { title: 'Affordable Rides', desc: 'Better prices for daily commutes' },
    { title: 'Eco Friendly', desc: 'Lower emissions for a cleaner environment' },
    { title: 'Trusted & Safe', desc: 'Verified riders and secure rides' },
    { title: 'Easy & Fast', desc: 'Quick booking and hassle-free travel' },
  ],
  faqTitle: 'Frequently Asked Questions',
  faqSubtitle: 'Everything you need to know about Path Mitra',
  faqs: [
    {
      q: 'How does Path Mitra work?',
      a: 'Download the app, enter your pickup and drop location, choose your ride type, and get matched with a verified rider instantly.',
    },
    {
      q: 'Is Path Mitra safe to use?',
      a: 'Yes. Partners are verified, and we offer live tracking, SOS support and 24/7 assistance.',
    },
    {
      q: 'How can I pay for my ride?',
      a: 'UPI, cards, Path Mitra wallet and cash are supported where available.',
    },
    {
      q: 'Can I share my ride with others?',
      a: 'Yes — use Share Ride or shared seat trips on fixed corridors to split the cost.',
    },
    {
      q: 'How do I contact customer support?',
      a: 'Use Support in the app, or the phone / email shown on our Contact page.',
    },
  ],
  footerDesc:
    'Path Mitra is committed to making every journey smarter, safer and more affordable while helping the environment.',
  aboutShort:
    'Path Mitra India connects passengers with verified local partners for city rides, shared seats, parcels and outstation trips.',
  /** Runtime flags for passenger / partner apps (not website layout) */
  apps: {
    passengerMaintenance: false,
    partnerMaintenance: false,
    maintenanceMessage: 'Path Mitra is under maintenance. Please try again shortly.',
    passengerMinBuild: 0,
    partnerMinBuild: 0,
    forceUpdateMessage: 'Please update the app to continue.',
  },
};
