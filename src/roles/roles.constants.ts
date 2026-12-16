import { Screen, UserRole } from '@prisma/client';

// Every screen the permission matrix currently covers — Attendance and
// Members are placeholders on the frontend today, but their rows exist
// now so nothing needs to change when those modules ship (same pattern
// as the notification config screen).
// DASHBOARD is deliberately excluded — it's always-on for every role
// (see RolesService.can/getForRole) and has no write action, so there's
// nothing for the matrix to configure.
export const ALL_SCREENS: Screen[] = [
  Screen.EMPLOYEES,
  Screen.ATTENDANCE,
  Screen.LEADS,
  Screen.NOTIFICATIONS,
  Screen.BRANCHES,
  Screen.MEMBERS,
  Screen.PLANS,
  Screen.EXPENSES,
  Screen.LEAVES,
  Screen.FORMS,
  Screen.FITNESS,
];

// Roles whose access is governed by the RolePermission matrix. OWNER is
// deliberately excluded — the owner always has full access and never
// gets matrix rows of its own. STAFF is included so any employee whose
// job title doesn't map to a named role (see NAMED_LOGIN_ROLE on the
// backend) still gets a configurable, seeded row instead of being
// silently locked out of every screen. MEMBER isn't part of this pass
// (no login flow wires it up yet) but is harmless to leave unseeded.
export const STAFF_ROLES: UserRole[] = [UserRole.BRANCH_MANAGER, UserRole.TRAINER, UserRole.FRONT_DESK, UserRole.STAFF];

// Seed-time defaults for a brand-new organization's RolePermission rows
// (see RolesService.ensureSeeded) — ONLY applied to rows that don't
// exist yet, same backfill-only-missing pattern as
// NotificationsService.listConfigs. The Owner always has full access
// and is never seeded here; everyone else starts restricted to what
// their role actually needs day-to-day, not wide open — the Owner can
// still open up or lock down any cell afterwards from Settings > Roles
// & Permissions, this only changes what a NEW org starts with.
//
// A screen omitted for a role defaults to { canRead: false, canWrite:
// false } (see DEFAULT_SCREEN_ACCESS below) — only the screens a role
// should actually touch are listed explicitly.
const FULL = { canRead: true, canWrite: true };
const READ_ONLY = { canRead: true, canWrite: false };
const NO_ACCESS = { canRead: false, canWrite: false };

export const DEFAULT_SCREEN_ACCESS = NO_ACCESS;

export const DEFAULT_ROLE_PERMISSIONS: Record<UserRole, Partial<Record<Screen, { canRead: boolean; canWrite: boolean }>>> = {
  [UserRole.OWNER]: {}, // unused — OWNER never gets seeded rows, see can()/getForRole().
  [UserRole.MEMBER]: {}, // unused today — no login flow wires MEMBER up yet.

  // Near-admin, but scoped to their own branch (branch scoping itself
  // is enforced elsewhere, not by this matrix). Can't create branches
  // or change plan pricing, and notification config stays read-only —
  // those are chain-wide/owner-level decisions.
  [UserRole.BRANCH_MANAGER]: {
    [Screen.EMPLOYEES]: FULL,
    [Screen.ATTENDANCE]: FULL,
    [Screen.LEADS]: FULL,
    [Screen.NOTIFICATIONS]: READ_ONLY,
    [Screen.BRANCHES]: READ_ONLY,
    [Screen.MEMBERS]: FULL,
    [Screen.PLANS]: READ_ONLY,
    [Screen.EXPENSES]: FULL,
    [Screen.LEAVES]: FULL,
    [Screen.FORMS]: FULL,
    [Screen.FITNESS]: FULL,
  },

  // Client-facing only: their assigned members (read-only profile
  // access) and full control of workout/diet plans, which is their
  // actual job. No visibility into staff, leads, billing, or branch
  // config. Applying for their own leave is always available
  // regardless of this matrix (see the LEAVES Screen doc comment).
  [UserRole.TRAINER]: {
    [Screen.ATTENDANCE]: READ_ONLY,
    [Screen.MEMBERS]: READ_ONLY,
    [Screen.FITNESS]: FULL,
  },

  // Front-of-house: check-ins, walk-in leads, and member registration
  // are their core job, so those are full read/write. Plans are
  // read-only — they assign an existing plan at sign-up but don't
  // create or reprice one. No access to staff, expenses, or config
  // screens.
  [UserRole.FRONT_DESK]: {
    [Screen.ATTENDANCE]: FULL,
    [Screen.LEADS]: FULL,
    [Screen.MEMBERS]: FULL,
    [Screen.PLANS]: READ_ONLY,
  },

  // Fallback for any employee whose job title doesn't map to a named
  // role (see NAMED_LOGIN_ROLE) — deliberately minimal rather than
  // inheriting any named role's access, since there's no real job
  // function backing this bucket. Just enough to not be completely
  // locked out: can see attendance and look up members.
  [UserRole.STAFF]: {
    [Screen.ATTENDANCE]: READ_ONLY,
    [Screen.MEMBERS]: READ_ONLY,
  },
};
