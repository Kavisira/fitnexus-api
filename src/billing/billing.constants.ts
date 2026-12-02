import { BillingCycle, SubscriptionTier } from '@prisma/client';

// Monthly price in INR (minor-unit-free — Cashfree's plan_amount takes a
// plain rupee amount, not paise) for each self-serve tier. ENTERPRISE
// has no listed price — an org only reaches it via a manual, off-platform
// arrangement, never through the checkout flow (see BillingService.checkout,
// which rejects ENTERPRISE outright).
export const TIER_MONTHLY_PRICE_INR: Record<SubscriptionTier, number | null> = {
  STARTER: 700,
  PLUS: 1300,
  GROWTH: 2500,
  PRO: 4500,
  SCALE: 7000,
  ENTERPRISE: null,
};

// Annual price = 10 months' worth of the monthly price (the "2 months
// free" discount agreed on) — computed here rather than stored, so the
// discount shape only ever needs to change in one place.
export function annualPriceInr(tier: SubscriptionTier): number | null {
  const monthly = TIER_MONTHLY_PRICE_INR[tier];
  return monthly === null ? null : monthly * 10;
}

// Quarterly = 3 months at the plain monthly rate — no discount, it's a
// shorter commitment than annual/half-yearly, just a billing
// convenience.
export function quarterlyPriceInr(tier: SubscriptionTier): number | null {
  const monthly = TIER_MONTHLY_PRICE_INR[tier];
  return monthly === null ? null : monthly * 3;
}

// Half-yearly = 5 months' worth of the monthly price (1 month free) —
// the same ~16.7% discount ratio as annual's "2 free out of 12", just
// scaled to a 6-month commitment.
export function halfYearlyPriceInr(tier: SubscriptionTier): number | null {
  const monthly = TIER_MONTHLY_PRICE_INR[tier];
  return monthly === null ? null : monthly * 5;
}

// Single source of truth for "how much does this tier cost at this
// billing cycle" — BillingService.checkout and the renewal/activation
// paths all go through this instead of re-deriving it per-cycle.
export function priceForCycle(tier: SubscriptionTier, cycle: BillingCycle): number | null {
  switch (cycle) {
    case 'ANNUAL': return annualPriceInr(tier);
    case 'HALF_YEARLY': return halfYearlyPriceInr(tier);
    case 'QUARTERLY': return quarterlyPriceInr(tier);
    default: return TIER_MONTHLY_PRICE_INR[tier];
  }
}

// How many days a single charge of this cycle covers — used to compute
// the next currentPeriodEnd on activation/renewal. Approximate on
// purpose (calendar months vary) — same spirit as the existing
// MONTHLY=30/ANNUAL=365 split this replaces.
export const BILLING_CYCLE_PERIOD_DAYS: Record<BillingCycle, number> = {
  MONTHLY: 30,
  QUARTERLY: 90,
  HALF_YEARLY: 182,
  ANNUAL: 365,
};

export function billingCycleLabel(cycle: BillingCycle | string | null | undefined): string {
  switch (cycle) {
    case 'ANNUAL': return 'annual';
    case 'HALF_YEARLY': return 'half-yearly';
    case 'QUARTERLY': return 'quarterly';
    default: return 'monthly';
  }
}

// Cashfree only has a plan_interval_type of MONTH/YEAR plus a plan_
// intervals COUNT — quarterly/half-yearly are both just "MONTH" at a
// count of 3/6, there's no native "QUARTER" interval type.
export function cashfreeIntervalForCycle(cycle: BillingCycle): { intervalType: 'MONTH' | 'YEAR'; intervalCount: number } {
  switch (cycle) {
    case 'ANNUAL': return { intervalType: 'YEAR', intervalCount: 1 };
    case 'HALF_YEARLY': return { intervalType: 'MONTH', intervalCount: 6 };
    case 'QUARTERLY': return { intervalType: 'MONTH', intervalCount: 3 };
    default: return { intervalType: 'MONTH', intervalCount: 1 };
  }
}

// The reverse mapping — Cashfree's webhook/sync payloads only ever
// report back intervalType + intervalCount (never our own BillingCycle
// enum), so activation/renewal handling needs to re-derive which cycle
// that actually was.
export function billingCycleFromInterval(intervalType: string | undefined, intervalCount: number | undefined): BillingCycle {
  if (intervalType === 'YEAR') return 'ANNUAL';
  const count = intervalCount ?? 1;
  if (count >= 6) return 'HALF_YEARLY';
  if (count >= 3) return 'QUARTERLY';
  return 'MONTHLY';
}

export interface TierLimits {
  maxBranches: number;
  maxMembers: number;
  maxEmployees: number;
  biometricAttendance: boolean;
}

// The actual caps/features each tier grants — the single source of
// truth every branch/member/employee-creation check and the sidenav's
// biometric-attendance gate reads from (see BillingService.effectiveLimits).
// ENTERPRISE's numbers are a placeholder ceiling for bookkeeping only;
// a real ENTERPRISE org's actual limits are whatever was manually
// agreed, not something this table enforces.
export const TIER_LIMITS: Record<SubscriptionTier, TierLimits> = {
  STARTER: { maxBranches: 1, maxMembers: 300, maxEmployees: 5, biometricAttendance: false },
  PLUS: { maxBranches: 2, maxMembers: 800, maxEmployees: 12, biometricAttendance: false },
  GROWTH: { maxBranches: 3, maxMembers: 2000, maxEmployees: 25, biometricAttendance: true },
  PRO: { maxBranches: 5, maxMembers: 5000, maxEmployees: 60, biometricAttendance: true },
  SCALE: { maxBranches: 10, maxMembers: 10000, maxEmployees: 150, biometricAttendance: true },
  ENTERPRISE: {
    maxBranches: Number.MAX_SAFE_INTEGER,
    maxMembers: Number.MAX_SAFE_INTEGER,
    maxEmployees: Number.MAX_SAFE_INTEGER,
    biometricAttendance: true,
  },
};

export const TRIAL_DAYS = 30;

// The tier a new org lands on when the signup form doesn't send one —
// the middle of the ladder (biometric attendance on, generous caps),
// so a first-time trial shows the fuller feature set rather than the
// most restrictive one. See AuthService.register.
export const DEFAULT_SIGNUP_TIER: SubscriptionTier = SubscriptionTier.GROWTH;

// Fixed order used for upgrade-direction validation (BillingService
// only allows a PAID org to move to a HIGHER index — see "upgrade
// only, no downgrade" in BillingService.checkout) and for finding the
// lowest tier that fits a given usage footprint (minEligibleTier
// below). ENTERPRISE is deliberately excluded — it's never a
// self-serve upgrade target.
export const SELF_SERVE_TIER_ORDER: SubscriptionTier[] = [
  SubscriptionTier.STARTER,
  SubscriptionTier.PLUS,
  SubscriptionTier.GROWTH,
  SubscriptionTier.PRO,
  SubscriptionTier.SCALE,
];

export interface UsageCounts {
  branches: number;
  members: number;
  employees: number;
  // Whether the org already has at least one biometric attendance
  // device registered — a tier that doesn't grant the feature can
  // never be "eligible" for an org actively using it, same idea as
  // the numeric caps.
  usesBiometric: boolean;
}

// Does this tier's limits cover a given usage footprint? Used both to
// gate which tiers are selectable at signup/trial-plan-switch time and
// to validate a checkout target — see BillingService.eligibleTiers and
// BillingService.checkout.
export function tierSatisfiesUsage(tier: SubscriptionTier, usage: UsageCounts): boolean {
  const limits = TIER_LIMITS[tier];
  return (
    usage.branches <= limits.maxBranches &&
    usage.members <= limits.maxMembers &&
    usage.employees <= limits.maxEmployees &&
    (!usage.usesBiometric || limits.biometricAttendance)
  );
}

// The lowest self-serve tier whose limits cover the given usage, or
// null if even SCALE doesn't fit (meaning only ENTERPRISE, arranged
// manually, actually covers this org). SELF_SERVE_TIER_ORDER is
// monotonically increasing in every dimension, so the first tier
// (in order) that satisfies the usage is also the lowest one that does.
export function minEligibleTier(usage: UsageCounts): SubscriptionTier | null {
  return SELF_SERVE_TIER_ORDER.find((tier) => tierSatisfiesUsage(tier, usage)) ?? null;
}

export interface TierOverage {
  branches: number;
  members: number;
  employees: number;
  // True when the org is actively using biometric attendance but this
  // tier doesn't grant the feature — not a count, so surfaced
  // separately (there's no number of "biometric devices to remove",
  // it's a yes/no feature gap).
  biometricConflict: boolean;
}

// How far over this tier's limits the org's current usage is, broken
// down per category — zero in a field means that category is fine.
// This is what drives the "remove 1 branch and 3 members to downgrade
// to Growth" message: tierSatisfiesUsage only ever said pass/fail,
// this says by how much and in which category.
export function tierOverage(tier: SubscriptionTier, usage: UsageCounts): TierOverage {
  const limits = TIER_LIMITS[tier];
  return {
    branches: Math.max(0, usage.branches - limits.maxBranches),
    members: Math.max(0, usage.members - limits.maxMembers),
    employees: Math.max(0, usage.employees - limits.maxEmployees),
    biometricConflict: usage.usesBiometric && !limits.biometricAttendance,
  };
}

// Turns a TierOverage into the sentence shown to the owner — only
// mentions categories that are actually over. Returns null when
// nothing is over (shouldn't normally be called in that case, but
// safe either way).
export function overageMessage(tierLabel: string, overage: TierOverage): string | null {
  const parts: string[] = [];
  if (overage.branches > 0) parts.push(`${overage.branches} ${overage.branches === 1 ? 'branch' : 'branches'}`);
  if (overage.members > 0) parts.push(`${overage.members} ${overage.members === 1 ? 'member' : 'members'}`);
  if (overage.employees > 0) parts.push(`${overage.employees} ${overage.employees === 1 ? 'employee' : 'employees'}`);
  if (overage.biometricConflict) parts.push('biometric attendance (turn off your biometric device(s) first)');
  if (parts.length === 0) return null;
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `Remove ${joined} to downgrade to ${tierLabel}.`;
}

export interface SubscriptionSummary {
  tier: SubscriptionTier | null;
  status: string;
  billingCycle: string | null;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
  isExpired: boolean;
}

// Single source of truth for "has this org's trial/paid period run
// out" — reused by JwtStrategy.validate (per-request auth check),
// toSubscriptionSummary below (login/dashboard display),
// SubscriptionGuard (write+read blocking once expired), and
// NotificationsCronService (suppressing renewal-flavored notifications
// once an org is locked out). Never trust a stored flag — always
// recompute from subscriptionStatus/currentPeriodEnd fresh.
export function isOrgSubscriptionExpired(org: { subscriptionStatus: string; currentPeriodEnd: Date | null }): boolean {
  return org.subscriptionStatus === 'EXPIRED' || (!!org.currentPeriodEnd && org.currentPeriodEnd.getTime() < Date.now());
}

// Shared by AuthService.login/getMe and BillingService.status — the
// single place that turns the raw Organization columns into the shape
// both the login response and the dashboard countdown widget read.
export function toSubscriptionSummary(org: {
  subscriptionTier: SubscriptionTier | null;
  subscriptionStatus: string;
  billingCycle: string | null;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
}): SubscriptionSummary {
  const isExpired = isOrgSubscriptionExpired(org);
  return {
    tier: org.subscriptionTier,
    status: org.subscriptionStatus,
    billingCycle: org.billingCycle,
    trialEndsAt: org.trialEndsAt,
    currentPeriodEnd: org.currentPeriodEnd,
    isExpired,
  };
}
