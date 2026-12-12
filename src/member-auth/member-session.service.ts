import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import {
  ACCESS_TOKEN_TTL,
  ACCESS_TOKEN_TTL_SECONDS,
  MEMBER_TOKEN_TYPE,
  REMEMBER_ME_DAYS,
  SHORT_SESSION_HOURS,
  SessionEndReason,
} from './member-auth.constants';
import { MEMBERSHIP_SELECT, membershipBlock, membershipBlocked, sessionEnded } from './member-access.util';
import { describeDevice, generateRefreshToken, sha256 } from './member-auth.util';

export interface MemberTokenPayload {
  sub: string; // MemberAccount id
  type: typeof MEMBER_TOKEN_TYPE;
  mid: string; // Member (membership) id this session is scoped to
  organizationId: string; // lets the global SubscriptionGuard block an expired gym
  sid: string; // MemberSession id
}

/** What MemberAuthGuard puts on request.user (read it with @CurrentMember()). */
export interface MemberContext {
  memberAccountId: string;
  memberId: string;
  organizationId: string;
  branchId: string;
  sessionId: string;
}

export interface StartSessionInput {
  memberAccountId: string;
  memberId: string;
  organizationId: string;
  rememberMe: boolean;
  userAgent?: string;
  installed?: boolean;
}

/**
 * Member-app sessions: a short-lived access token (15 min) plus an
 * opaque refresh token that is rotated on every use. One row per
 * device; any number of devices may be signed in at once.
 */
@Injectable()
export class MemberSessionService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
  ) {}

  private nextExpiry(rememberMe: boolean): Date {
    const ms = rememberMe ? REMEMBER_ME_DAYS * 24 * 60 * 60 * 1000 : SHORT_SESSION_HOURS * 60 * 60 * 1000;
    return new Date(Date.now() + ms);
  }

  private async issueTokens(session: { id: string; memberAccountId: string; memberId: string; expiresAt: Date }, organizationId: string, refreshToken: string) {
    const payload: MemberTokenPayload = {
      sub: session.memberAccountId,
      type: MEMBER_TOKEN_TYPE,
      mid: session.memberId,
      organizationId,
      sid: session.id,
    };
    const accessToken = await this.jwt.signAsync(payload, { expiresIn: ACCESS_TOKEN_TTL });
    return {
      accessToken,
      refreshToken,
      accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
      sessionExpiresAt: session.expiresAt,
    };
  }

  async start(input: StartSessionInput) {
    const refreshToken = generateRefreshToken();
    const session = await this.prisma.memberSession.create({
      data: {
        memberAccountId: input.memberAccountId,
        memberId: input.memberId,
        refreshTokenHash: sha256(refreshToken),
        rememberMe: input.rememberMe,
        deviceLabel: describeDevice(input.userAgent, !!input.installed),
        userAgent: input.userAgent?.slice(0, 500),
        expiresAt: this.nextExpiry(input.rememberMe),
      },
    });
    return this.issueTokens(session, input.organizationId, refreshToken);
  }

  /** Swaps a refresh token for a new access + refresh token pair. A
   * remembered session slides forward 30 days; a short one doesn't. */
  async refresh(rawRefreshToken: string) {
    const session = await this.prisma.memberSession.findUnique({
      where: { refreshTokenHash: sha256(rawRefreshToken) },
      include: { member: { select: MEMBERSHIP_SELECT } },
    });
    if (!session) {
      throw sessionEnded('SIGNED_OUT');
    }
    if (session.revokedAt) {
      throw sessionEnded(session.revokedReason ?? 'SIGNED_OUT');
    }
    if (session.expiresAt.getTime() < Date.now()) {
      await this.revoke(session.id, 'EXPIRED');
      throw sessionEnded('EXPIRED');
    }

    const block = membershipBlock(session.member);
    if (block === 'GYM_UNAVAILABLE') {
      // Keep the session: it works again once the gym renews FitNexus.
      throw membershipBlocked(block, session.member.organization.name);
    }
    if (block) {
      await this.revoke(session.id, 'ACCESS_DISABLED');
      throw sessionEnded('ACCESS_DISABLED');
    }

    const refreshToken = generateRefreshToken();
    const updated = await this.prisma.memberSession.update({
      where: { id: session.id },
      data: {
        refreshTokenHash: sha256(refreshToken),
        lastUsedAt: new Date(),
        ...(session.rememberMe ? { expiresAt: this.nextExpiry(true) } : {}),
      },
    });
    return this.issueTokens(updated, session.member.organizationId, refreshToken);
  }

  /** Per-request check behind MemberAuthGuard: the session must still be
   * live and its membership still allowed. (An expired gym subscription
   * is already blocked earlier by the global SubscriptionGuard.) */
  async validate(payload: MemberTokenPayload): Promise<MemberContext> {
    const session = await this.prisma.memberSession.findUnique({
      where: { id: payload.sid },
      select: {
        id: true,
        memberAccountId: true,
        memberId: true,
        revokedAt: true,
        revokedReason: true,
        expiresAt: true,
        member: { select: MEMBERSHIP_SELECT },
      },
    });
    if (!session || session.memberAccountId !== payload.sub || session.memberId !== payload.mid) {
      throw sessionEnded('SIGNED_OUT');
    }
    if (session.revokedAt) {
      throw sessionEnded(session.revokedReason ?? 'SIGNED_OUT');
    }
    if (session.expiresAt.getTime() < Date.now()) {
      throw sessionEnded('EXPIRED');
    }
    const block = membershipBlock(session.member);
    if (block && block !== 'GYM_UNAVAILABLE') {
      throw sessionEnded('ACCESS_DISABLED');
    }
    return {
      memberAccountId: session.memberAccountId,
      memberId: session.memberId,
      organizationId: session.member.organizationId,
      branchId: session.member.branchId,
      sessionId: session.id,
    };
  }

  async revoke(sessionId: string, reason: SessionEndReason): Promise<void> {
    await this.prisma.memberSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  /** Ends every session of one membership (staff actions). */
  async revokeAllForMember(memberId: string, reason: SessionEndReason): Promise<number> {
    const result = await this.prisma.memberSession.updateMany({
      where: { memberId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return result.count;
  }

  /** "Sign out everywhere else" from the Devices & security screen. */
  async revokeOthers(memberAccountId: string, keepSessionId: string): Promise<number> {
    const result = await this.prisma.memberSession.updateMany({
      where: { memberAccountId, revokedAt: null, id: { not: keepSessionId } },
      data: { revokedAt: new Date(), revokedReason: 'SIGNED_OUT_ELSEWHERE' },
    });
    return result.count;
  }

  /** Active devices for the Devices & security screen. */
  listActive(memberAccountId: string) {
    return this.prisma.memberSession.findMany({
      where: { memberAccountId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastUsedAt: 'desc' },
      select: {
        id: true,
        deviceLabel: true,
        createdAt: true,
        lastUsedAt: true,
        member: { select: { organization: { select: { name: true } }, branch: { select: { location: true } } } },
      },
    });
  }
}
