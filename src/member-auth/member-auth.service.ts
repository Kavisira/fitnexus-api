import { BadRequestException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MemberStatus, NotificationType, OtpChannel } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OTP_DEBUG_EXPOSE } from '../auth/otp.service';
import { memberPhoneKey } from '../common/phone.util';
import { MemberThrottleService, phoneThrottleKey } from './member-throttle.service';
import { MemberContext, MemberSessionService } from './member-session.service';
import {
  CODE_TTL_MINUTES,
  MEMBER_SELECTION_TOKEN_TYPE,
  RESEND_AFTER_SECONDS,
  SELECTION_TOKEN_TTL,
} from './member-auth.constants';
import { MEMBERSHIP_SELECT, MembershipRow, membershipBlock, membershipBlocked, toMembershipSummary } from './member-access.util';
import { generateSignInCode, hashSignInCode, hashesMatch } from './member-auth.util';
import { HelpRequestDto, RequestCodeDto, SelectMembershipDto, SwitchMembershipDto, VerifyCodeDto } from './dto/member-auth.dto';

/** Code requests always take at least this long, whether or not the
 * number is on file, so response time can't reveal who is a member. */
const MIN_REQUEST_RESPONSE_MS = 1500;

interface ClientInfo {
  ip: string;
  userAgent?: string;
}

@Injectable()
export class MemberAuthService {
  private readonly logger = new Logger(MemberAuthService.name);
  private readonly codeSecret: string;

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private throttle: MemberThrottleService,
    private sessions: MemberSessionService,
    private whatsapp: WhatsappService,
    private email: EmailService,
    private notifications: NotificationsService,
    config: ConfigService,
  ) {
    this.codeSecret = config.get<string>('MEMBER_OTP_SECRET') ?? config.get<string>('JWT_SECRET') ?? 'change-me-in-production';
  }

  private keyOrThrow(phone: string): string {
    const key = memberPhoneKey(phone);
    if (!key || key.length < 10 || key.length > 15) {
      throw new BadRequestException({ message: 'Enter a valid mobile number.', code: 'INVALID_PHONE' });
    }
    return key;
  }

  /** Memberships a code may be sent for: active, app on, not turned off.
   * (A gym whose FitNexus subscription expired still gets the code, so
   * verify can show the member why the app is unavailable.) */
  private findCodeEligibleMembers(phoneKey: string) {
    return this.prisma.member.findMany({
      where: {
        phoneKey,
        status: MemberStatus.ACTIVE,
        appAccessDisabled: false,
        organization: { memberAppEnabled: true },
      },
      select: { id: true, email: true, memberAccountId: true },
    });
  }

  private async padResponse(startedAt: number): Promise<void> {
    const remaining = MIN_REQUEST_RESPONSE_MS - (Date.now() - startedAt);
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }
  }

  // ---- Sign-in flow 1: request a code ----

  /**
   * Always answers the same way — "if this number is registered, we've
   * sent a code" — so it can't be used to look up members. The code is
   * only generated and sent when the number has an eligible membership.
   */
  async requestCode(dto: RequestCodeDto, client: ClientInfo) {
    const startedAt = Date.now();
    const phoneKey = this.keyOrThrow(dto.phone);
    const throttleKey = phoneThrottleKey(phoneKey);

    await this.throttle.registerIpRequest(client.ip);
    await this.throttle.assertNotLocked(throttleKey);
    await this.throttle.registerCodeRequest(throttleKey);

    let debugOtp: string | undefined;
    const eligible = await this.findCodeEligibleMembers(phoneKey);
    if (eligible.length > 0) {
      const channel = dto.channel === 'EMAIL' ? OtpChannel.EMAIL : OtpChannel.PHONE;
      const email = eligible.find((m) => !!m.email)?.email ?? null;
      if (channel === OtpChannel.PHONE || email) {
        debugOtp = await this.issueCode(phoneKey, channel, email);
      }
    }

    await this.padResponse(startedAt);
    return {
      resendAfterSeconds: RESEND_AFTER_SECONDS,
      expiresInMinutes: CODE_TTL_MINUTES,
      // TEMPORARY, TESTING-ONLY — see OTP_DEBUG_EXPOSE in auth/otp.service.ts.
      ...(OTP_DEBUG_EXPOSE && debugOtp ? { debugOtp } : {}),
    };
  }

  /** Creates/links the MemberAccount, replaces any earlier code, stores
   * only its HMAC, and sends it. Returns the raw code for debugOtp only. */
  private async issueCode(phoneKey: string, channel: OtpChannel, email: string | null): Promise<string> {
    const account = await this.prisma.memberAccount.upsert({
      where: { phoneKey },
      create: { phoneKey },
      update: {},
    });
    await this.prisma.member.updateMany({
      where: { phoneKey, memberAccountId: null },
      data: { memberAccountId: account.id },
    });

    const now = new Date();
    await this.prisma.memberOtp.updateMany({ where: { phoneKey, consumedAt: null }, data: { consumedAt: now } });

    const code = generateSignInCode();
    await this.prisma.memberOtp.create({
      data: {
        phoneKey,
        channel,
        codeHash: hashSignInCode(this.codeSecret, phoneKey, code),
        expiresAt: new Date(now.getTime() + CODE_TTL_MINUTES * 60 * 1000),
      },
    });

    // Both senders are fail-soft (log instead of throwing), so delivery
    // trouble can't turn into a different response for this number.
    if (channel === OtpChannel.EMAIL && email) {
      await this.email.sendOtp(email, code);
    } else {
      await this.whatsapp.sendOtp(phoneKey, code);
    }
    return code;
  }

  // ---- Sign-in flow 2: verify the code ----

  async verifyCode(dto: VerifyCodeDto, client: ClientInfo) {
    const phoneKey = this.keyOrThrow(dto.phone);
    const throttleKey = phoneThrottleKey(phoneKey);

    await this.throttle.registerIpRequest(client.ip);
    await this.throttle.assertNotLocked(throttleKey);

    const otp = await this.prisma.memberOtp.findFirst({
      where: { phoneKey, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    const valid = !!otp && hashesMatch(otp.codeHash, hashSignInCode(this.codeSecret, phoneKey, dto.code));

    if (!valid) {
      // Same answer for a wrong code, an expired code, and a number that
      // never had one — so this can't reveal who is a member either.
      const { locked, attemptsLeft } = await this.throttle.registerFailure(throttleKey);
      if (locked) {
        await this.throttle.assertNotLocked(throttleKey);
      }
      throw new BadRequestException({ message: 'That code is wrong or has expired.', code: 'INVALID_CODE', attemptsLeft });
    }

    await this.prisma.memberOtp.update({ where: { id: otp.id }, data: { consumedAt: new Date() } });
    await this.throttle.registerSuccess(throttleKey);

    const account = await this.prisma.memberAccount.update({
      where: { phoneKey },
      data: { lastLoginAt: new Date() },
    });
    return this.finishSignIn(account.id, {
      rememberMe: dto.rememberMe ?? true,
      installed: dto.installed,
      userAgent: client.userAgent,
    });
  }

  private loadMemberships(memberAccountId: string): Promise<MembershipRow[]> {
    return this.prisma.member.findMany({
      where: { memberAccountId, organization: { memberAppEnabled: true } },
      select: MEMBERSHIP_SELECT,
      orderBy: { endDate: 'desc' },
    });
  }

  /** One usable membership → signed in. Several → the gym picker
   * (sign-in flow 3). None → why not (flow 9). */
  private async finishSignIn(memberAccountId: string, opts: { rememberMe: boolean; installed?: boolean; userAgent?: string }) {
    const memberships = await this.loadMemberships(memberAccountId);
    const usable = memberships.filter((m) => membershipBlock(m) === null);

    if (usable.length === 0) {
      const first = memberships[0];
      const block = memberships.some((m) => membershipBlock(m) === 'GYM_UNAVAILABLE') ? 'GYM_UNAVAILABLE' : 'ACCESS_DISABLED';
      throw membershipBlocked(block, first?.organization.name);
    }

    if (usable.length === 1) {
      return this.startSession(memberAccountId, usable[0], opts);
    }

    const selectionToken = await this.jwt.signAsync(
      { sub: memberAccountId, type: MEMBER_SELECTION_TOKEN_TYPE },
      { expiresIn: SELECTION_TOKEN_TTL },
    );
    return {
      requiresMembershipChoice: true,
      selectionToken,
      memberships: memberships.filter((m) => membershipBlock(m) !== 'INACTIVE').map(toMembershipSummary),
    };
  }

  private async startSession(
    memberAccountId: string,
    membership: MembershipRow,
    opts: { rememberMe: boolean; installed?: boolean; userAgent?: string },
  ) {
    const tokens = await this.sessions.start({
      memberAccountId,
      memberId: membership.id,
      organizationId: membership.organizationId,
      rememberMe: opts.rememberMe,
      installed: opts.installed,
      userAgent: opts.userAgent,
    });
    return { requiresMembershipChoice: false, ...tokens, membership: toMembershipSummary(membership) };
  }

  // ---- Sign-in flow 3: choose gym ----

  async selectMembership(dto: SelectMembershipDto, client: ClientInfo) {
    let accountId: string;
    try {
      const payload = await this.jwt.verifyAsync<{ sub: string; type: string }>(dto.selectionToken);
      if (payload.type !== MEMBER_SELECTION_TOKEN_TYPE) throw new Error('wrong token type');
      accountId = payload.sub;
    } catch {
      throw new UnauthorizedException({ message: 'This sign-in has timed out. Please start again.', code: 'SELECTION_EXPIRED' });
    }
    const membership = await this.usableMembershipOrThrow(accountId, dto.memberId);
    return this.startSession(accountId, membership, {
      rememberMe: dto.rememberMe ?? true,
      installed: dto.installed,
      userAgent: client.userAgent,
    });
  }

  private async usableMembershipOrThrow(memberAccountId: string, memberId: string): Promise<MembershipRow> {
    const membership = await this.prisma.member.findFirst({
      where: { id: memberId, memberAccountId },
      select: MEMBERSHIP_SELECT,
    });
    if (!membership) {
      throw new NotFoundException('Membership not found.');
    }
    const block = membershipBlock(membership);
    if (block) {
      throw membershipBlocked(block, membership.organization.name);
    }
    return membership;
  }

  // ---- Signed-in member: profile switcher, devices, sign out ----

  async listMemberships(member: MemberContext) {
    const memberships = await this.loadMemberships(member.memberAccountId);
    return memberships
      .filter((m) => membershipBlock(m) !== 'INACTIVE')
      .map((m) => ({ ...toMembershipSummary(m), current: m.id === member.memberId }));
  }

  /** Profile → Switch gym. Starts a session for the other membership
   * and ends the current one. */
  async switchMembership(member: MemberContext, dto: SwitchMembershipDto, client: ClientInfo & { installed?: boolean }) {
    const membership = await this.usableMembershipOrThrow(member.memberAccountId, dto.memberId);
    const current = await this.prisma.memberSession.findUnique({ where: { id: member.sessionId }, select: { rememberMe: true } });
    const result = await this.startSession(member.memberAccountId, membership, {
      rememberMe: current?.rememberMe ?? true,
      installed: client.installed,
      userAgent: client.userAgent,
    });
    await this.sessions.revoke(member.sessionId, 'SWITCHED_MEMBERSHIP');
    return result;
  }

  async me(member: MemberContext) {
    const row = await this.prisma.member.findUniqueOrThrow({
      where: { id: member.memberId },
      select: {
        ...MEMBERSHIP_SELECT,
        phone: true,
        email: true,
        photoUrl: true,
        preferredLanguage: true,
        startDate: true,
        plan: { select: { id: true, name: true } },
        branch: { select: { id: true, location: true, phone: true } },
      },
    });
    const otherMemberships = await this.prisma.member.count({
      where: {
        memberAccountId: member.memberAccountId,
        id: { not: member.memberId },
        status: MemberStatus.ACTIVE,
        appAccessDisabled: false,
        organization: { memberAppEnabled: true },
      },
    });
    return {
      ...toMembershipSummary(row),
      phone: row.phone,
      email: row.email,
      photoUrl: row.photoUrl,
      preferredLanguage: row.preferredLanguage,
      startDate: row.startDate,
      plan: row.plan,
      branch: row.branch,
      canSwitchMembership: otherMemberships > 0,
    };
  }

  async listDevices(member: MemberContext) {
    const sessions = await this.sessions.listActive(member.memberAccountId);
    return sessions.map((s) => ({
      id: s.id,
      deviceLabel: s.deviceLabel,
      gym: s.member.organization.name,
      branch: s.member.branch.location,
      signedInAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      current: s.id === member.sessionId,
    }));
  }

  async signOutDevice(member: MemberContext, sessionId: string) {
    const session = await this.prisma.memberSession.findFirst({
      where: { id: sessionId, memberAccountId: member.memberAccountId },
      select: { id: true },
    });
    if (!session) {
      throw new NotFoundException('Device not found.');
    }
    await this.sessions.revoke(session.id, sessionId === member.sessionId ? 'SIGNED_OUT' : 'SIGNED_OUT_ELSEWHERE');
    return { signedOut: true };
  }

  async signOutOtherDevices(member: MemberContext) {
    const count = await this.sessions.revokeOthers(member.memberAccountId, member.sessionId);
    return { signedOut: count };
  }

  async logout(member: MemberContext) {
    await this.sessions.revoke(member.sessionId, 'SIGNED_OUT');
    return { signedOut: true };
  }

  refresh(refreshToken: string) {
    return this.sessions.refresh(refreshToken);
  }

  // ---- Sign-in flow 6: ask the front desk for help ----

  /** Notifies the gym's front desk (bell + optional WhatsApp/email per
   * the MEMBER_APP_HELP config). Same response whether or not the number
   * is on file, at most once an hour per number. */
  async helpRequest(dto: HelpRequestDto, client: ClientInfo) {
    const phoneKey = this.keyOrThrow(dto.phone);
    await this.throttle.registerIpRequest(client.ip);

    if (await this.throttle.claimHelpRequestSlot(phoneThrottleKey(phoneKey))) {
      const members = await this.prisma.member.findMany({
        where: { phoneKey, organization: { memberAppEnabled: true } },
        select: { id: true, name: true, phone: true, organizationId: true },
      });
      const today = new Date().toISOString().slice(0, 10);
      for (const m of members) {
        try {
          await this.notifications.notify(m.organizationId, {
            type: NotificationType.MEMBER_APP_HELP,
            title: 'Member needs help signing in',
            message: `${m.name} (${m.phone}) asked for help signing in to the member app. Check the mobile number on their membership.`,
            entityType: 'member',
            entityId: m.id,
            groupKey: `member-app-help:${m.id}:${today}`,
          });
        } catch (err) {
          this.logger.warn(`Help request notification failed for member ${m.id}: ${(err as Error).message}`);
        }
      }
    }
    return { received: true };
  }
}
