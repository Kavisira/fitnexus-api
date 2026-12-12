import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { MemberStatus } from '@prisma/client';
import { isOrgSubscriptionExpired } from '../billing/billing.constants';
import { SessionEndReason } from './member-auth.constants';

/** Prisma select for everything sign-in needs to know about a membership. */
export const MEMBERSHIP_SELECT = {
  id: true,
  name: true,
  status: true,
  endDate: true,
  appAccessDisabled: true,
  organizationId: true,
  branchId: true,
  organization: {
    select: { id: true, name: true, logoUrl: true, memberAppEnabled: true, subscriptionStatus: true, currentPeriodEnd: true },
  },
  branch: { select: { id: true, location: true } },
} as const;

export interface MembershipRow {
  id: string;
  name: string;
  status: MemberStatus;
  endDate: Date;
  appAccessDisabled: boolean;
  organizationId: string;
  branchId: string;
  organization: {
    id: string;
    name: string;
    logoUrl: string | null;
    memberAppEnabled: boolean;
    subscriptionStatus: string;
    currentPeriodEnd: Date | null;
  };
  branch: { id: string; location: string };
}

/** Why a membership can't be used in the member app right now, or null
 * if it can. An expired membership (endDate passed) is still usable —
 * the app opens read-only for it. */
export type MembershipBlock = 'GYM_APP_OFF' | 'GYM_UNAVAILABLE' | 'ACCESS_DISABLED' | 'INACTIVE';

export function membershipBlock(m: MembershipRow): MembershipBlock | null {
  if (!m.organization.memberAppEnabled) return 'GYM_APP_OFF';
  if (isOrgSubscriptionExpired(m.organization)) return 'GYM_UNAVAILABLE';
  if (m.appAccessDisabled) return 'ACCESS_DISABLED';
  if (m.status !== MemberStatus.ACTIVE) return 'INACTIVE';
  return null;
}

/** Shape the app shows in the gym picker and after sign-in. */
export function toMembershipSummary(m: MembershipRow) {
  const block = membershipBlock(m);
  return {
    memberId: m.id,
    name: m.name,
    gym: { id: m.organization.id, name: m.organization.name, logoUrl: m.organization.logoUrl },
    branch: m.branch,
    endDate: m.endDate,
    isExpired: m.endDate.getTime() < Date.now(),
    selectable: block === null,
    unavailableReason: block,
  };
}

export function sessionEnded(reason: SessionEndReason | string): UnauthorizedException {
  return new UnauthorizedException({ message: 'Your session has ended. Please sign in again.', code: 'SESSION_ENDED', reason });
}

/** The 403 the app turns into the "App access turned off" / "app
 * unavailable" screen (sign-in flow 9). */
export function membershipBlocked(block: MembershipBlock, gymName?: string): ForbiddenException {
  if (block === 'GYM_UNAVAILABLE') {
    return new ForbiddenException({
      message: `${gymName ?? 'Your gym'}'s app is unavailable right now.`,
      code: 'GYM_UNAVAILABLE',
      gymName,
    });
  }
  return new ForbiddenException({
    message: `${gymName ?? 'Your gym'} has turned off your app access.`,
    code: 'ACCESS_DISABLED',
    gymName,
  });
}
