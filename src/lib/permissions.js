/**
 * Admin permission catalog. SUPER_ADMIN (Owner) has every permission.
 * ADMIN users get exactly what the owner ticks in AdminUser.permissions.
 */

const GROUPS = [
  {
    id: 'overview',
    label: 'Overview',
    permissions: [{ key: 'dashboard.view', label: 'View dashboard' }],
  },
  {
    id: 'kyc',
    label: 'Partner verification',
    permissions: [
      { key: 'kyc.view', label: 'See pending partners' },
      { key: 'kyc.documents', label: 'Open KYC documents' },
      { key: 'kyc.review', label: 'Approve / reject KYC' },
    ],
  },
  {
    id: 'users',
    label: 'Customers & partners',
    permissions: [
      { key: 'customers.view', label: 'View customers' },
      { key: 'drivers.view', label: 'View partners' },
      { key: 'vehicles.view', label: 'View vehicles' },
      { key: 'vehicles.edit', label: 'Mark vehicles commercial' },
      { key: 'contacts.view', label: 'See full phone numbers' },
      { key: 'users.block', label: 'Block / unblock accounts' },
    ],
  },
  {
    id: 'rides',
    label: 'Rides',
    permissions: [
      { key: 'rides.view', label: 'View rides & history' },
      { key: 'rides.refund', label: 'Refund a ride / waive commission (second approval)' },
    ],
  },
  {
    id: 'routes',
    label: 'Route trips',
    permissions: [
      { key: 'routes.view', label: 'View route trips & bookings' },
      { key: 'routes.manage', label: 'Manage boarding points' },
    ],
  },
  {
    id: 'support',
    label: 'Support',
    permissions: [
      { key: 'complaints.view', label: 'View complaints' },
      { key: 'complaints.handle', label: 'Update complaints' },
    ],
  },
  {
    id: 'safety',
    label: 'Safety desk',
    permissions: [
      { key: 'safety.view', label: 'See SOS incidents' },
      { key: 'safety.handle', label: 'Handle incidents & export reports' },
    ],
  },
  {
    id: 'money',
    label: 'Wallets & payouts',
    permissions: [
      { key: 'wallets.view', label: 'View wallets & transactions' },
      { key: 'wallets.recheck', label: 'Re-check stuck Razorpay top-ups' },
      { key: 'payouts.view', label: 'View withdrawals' },
      { key: 'payouts.approve', label: 'Mark paid / reject withdrawals' },
    ],
  },
  {
    id: 'commercial',
    label: 'Pricing & offers',
    permissions: [
      { key: 'pricing.view', label: 'View categories & fares' },
      { key: 'pricing.edit', label: 'Change fares & commission' },
      { key: 'coupons.manage', label: 'Create / pause coupons' },
      { key: 'notifications.broadcast', label: 'Send broadcast notifications' },
    ],
  },
  {
    id: 'reports',
    label: 'Reports & records',
    permissions: [
      { key: 'reports.view', label: 'View reports' },
      { key: 'reports.export', label: 'Export data' },
      { key: 'audit.view', label: 'View audit log' },
    ],
  },
  {
    id: 'platform',
    label: 'Platform',
    permissions: [
      { key: 'settings.view', label: 'View settings' },
      { key: 'settings.edit', label: 'Change settings' },
      { key: 'admins.manage', label: 'Add / edit staff' },
      { key: 'approvals.decide', label: 'Legacy dual-approval (unused)' },
    ],
  },
];

const ALL = GROUPS.flatMap((g) => g.permissions.map((p) => p.key));

/** Starting points on the Staff form; the owner can still tick/untick each box */
const PRESETS = [
  {
    id: 'full',
    label: 'Full access (all permissions)',
    permissions: [...ALL],
  },
  {
    id: 'verification',
    label: 'KYC desk',
    permissions: ['dashboard.view', 'kyc.view', 'kyc.documents', 'kyc.review', 'drivers.view', 'vehicles.view'],
  },
  {
    id: 'support',
    label: 'Support',
    permissions: [
      'dashboard.view', 'customers.view', 'drivers.view', 'rides.view',
      'routes.view', 'complaints.view', 'complaints.handle', 'wallets.view',
    ],
  },
  {
    id: 'safety',
    label: 'Safety desk',
    permissions: [
      'dashboard.view', 'safety.view', 'safety.handle', 'rides.view',
      'routes.view', 'customers.view', 'drivers.view', 'contacts.view',
    ],
  },
  {
    id: 'accountant',
    label: 'Accountant',
    permissions: [
      'dashboard.view', 'wallets.view', 'wallets.recheck', 'rides.view', 'rides.refund',
      'payouts.view', 'payouts.approve', 'reports.view', 'reports.export',
    ],
  },
  {
    id: 'operations',
    label: 'Operations',
    permissions: [
      'dashboard.view', 'pricing.view', 'coupons.manage', 'notifications.broadcast',
      'routes.view', 'routes.manage', 'vehicles.view', 'vehicles.edit', 'rides.view', 'reports.view',
    ],
  },
  {
    id: 'viewer',
    label: 'Viewer (read-only)',
    permissions: [
      'dashboard.view', 'customers.view', 'drivers.view', 'vehicles.view', 'rides.view',
      'routes.view', 'pricing.view', 'reports.view',
    ],
  },
];

const OWNER_ROLE = 'SUPER_ADMIN';
const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN'];

function isOwner(user) {
  return user?.role === OWNER_ROLE;
}

/** Effective permission list for a user (Owner → every permission) */
function permissionsOf(user) {
  if (isOwner(user)) return [...ALL];
  if (user?.role !== 'ADMIN') return [];
  return (user.admin?.permissions || []).filter((p) => ALL.includes(p));
}

function can(user, ...keys) {
  if (isOwner(user)) return true;
  const mine = permissionsOf(user);
  return keys.some((k) => mine.includes(k));
}

/** Drop unknown keys and duplicates */
function clean(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(String))].filter((p) => ALL.includes(p));
}

module.exports = { GROUPS, ALL, PRESETS, OWNER_ROLE, ADMIN_ROLES, isOwner, permissionsOf, can, clean };
